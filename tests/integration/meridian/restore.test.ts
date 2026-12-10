import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { backupDatabase, restoreDatabase } from "../../../src/db/backup";
import { closeDatabase } from "../../../src/db/client";
import { create, get, history } from "../../../src/db/store";
import { runAnalysis } from "../../../src/server/analysis-process";
import type { Fields } from "../../../src/server/contracts";
import { runModelJob, runScenarioJob } from "../../../src/server/analysis-jobs";
import { prepareScenario } from "../../../src/server/research";

test("G49 restores archived Meridian results and verifies the saved calculation", async () => {
  if (process.env.APP_MODE !== "test" || !process.env.DATABASE_URL) {
    throw new Error("Kør restoreprøven med pnpm run test:restore.");
  }

  const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
  const sourceName = `intelligence_model_source_${suffix}`;
  const targetName = `intelligence_model_restore_${suffix}`;
  const sourceUrl = new URL(process.env.DATABASE_URL);
  const targetUrl = new URL(process.env.DATABASE_URL);
  sourceUrl.pathname = `/${sourceName}`;
  targetUrl.pathname = `/${targetName}`;
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });

  const directory = await mkdtemp(resolve("work", "meridian-restore-"));
  const sourceArtifacts = join(directory, "artifacts-source");
  const targetArtifacts = join(directory, "artifacts-restored");
  const backups = join(directory, "encrypted-backups");
  const cachedArtifact = process.env.MERIDIAN_RESTORE_ARTIFACT;
  const modelId = cachedArtifact ? basename(resolve(cachedArtifact)) : randomUUID();
  const openedAt = performance.now();

  try {
    await pool.query(`create database "${sourceName}"`);
    vi.stubEnv("DATABASE_URL", sourceUrl.href);
    vi.stubEnv("ANALYTICS_ARTIFACT_DIR", sourceArtifacts);
    vi.stubEnv("BACKUP_DESTINATION", backups);
    await promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/migrate.ts"]);

    const input = { fixture: "national", profile: "smoke" };
    if (cachedArtifact) {
      // The real trainer checks the manifest, request hash, pinned engine and all file digests.
      await mkdir(sourceArtifacts, { recursive: true, mode: 0o700 });
      await cp(cachedArtifact, join(sourceArtifacts, modelId), { recursive: true, force: false, errorOnExist: true });
    }
    const fitted = await runModelJob("model_fit", input, modelId, "test");
    expect(fitted).toMatchObject({ modelArtifact: modelId, evidenceMode: "synthetic", weeks: 156 });
    expect(fitted.provenance).toMatchObject({ engine: "google-meridian", engineVersion: "1.4.0", profile: "smoke" });

    const original = await get("model", modelId);
    expect(original?.data.inputChecksum).toBe(fitted.inputChecksum);
    const channelIds = ["search", "social", "streaming", "outdoor"];
    const baselines = [40000, 30000, 30000, 30000];
    const spending = [50000, 30000, 25000, 25000];
    const scenario = await create("scenario", {
      name: "Meridian restoreøvelse", type: "model", budget: "130000",
      modelId, baselineSnapshot: fitted.snapshotId, allowDiagnostic: true,
      channels: channelIds.map((id, i) => ({ id, baseline: String(baselines[i]), spend: String(spending[i]) })),
    });
    const preRestoreRequest = await prepareScenario(scenario, {}, "test");
    const preRestoreResult = await runScenarioJob("scenario_simulate", preRestoreRequest, "test");
    expect(preRestoreResult).toMatchObject({ modelArtifact: modelId, status: "calculated", posteriorDraws: 64, diagnosticOnly: true });
    expect(preRestoreResult.modelInputChecksum).toBe(fitted.inputChecksum);
    const originalPosterior = await readFile(join(sourceArtifacts, modelId, "posterior.nc"));
    const posteriorHash = createHash("sha256").update(originalPosterior).digest("hex");
    expect(originalPosterior.length).toBeGreaterThan(10000);

    const archivedAt = performance.now();
    const backup = await backupDatabase();
    const backupPath = join(backups, backup.fileName);
    const ciphertext = await readFile(backupPath);
    expect(ciphertext.subarray(0, 8).toString()).toBe("GROWTHB1");
    expect(ciphertext.includes(Buffer.from(modelId))).toBe(false);
    expect(ciphertext.includes(Buffer.from(posteriorHash))).toBe(false);
    expect(backup.fileCount).toBe(5);
    const archiveMs = Math.round(performance.now() - archivedAt);
    await closeDatabase();
    await rm(sourceArtifacts, { recursive: true });

    await pool.query(`create database "${targetName}"`);
    vi.stubEnv("DATABASE_URL", targetUrl.href);
    vi.stubEnv("ANALYTICS_ARTIFACT_DIR", targetArtifacts);
    vi.stubEnv("APP_MODE", "production");
    await expect(restoreDatabase(backupPath)).rejects.toMatchObject({ code: "database_mode_mismatch" });
    vi.stubEnv("APP_MODE", "test");

    const restoreStartedAt = performance.now();
    await expect(restoreDatabase(backupPath)).resolves.toMatchObject({ restored: true, dataMode: "test", fileCount: 5 });
    const restoreMs = Math.round(performance.now() - restoreStartedAt);
    expect(await get("model", modelId)).toEqual(original);
    expect((await history("model", modelId)).map(item => item.version)).toEqual([2, 1]);

    const restored = await runAnalysis("model-inspect", { modelArtifact: modelId }, "test");
    expect(restored).toEqual(original?.data.result);
    const restoredPosterior = await readFile(join(targetArtifacts, modelId, "posterior.nc"));
    expect(createHash("sha256").update(restoredPosterior).digest("hex")).toBe(posteriorHash);
    await expect(runAnalysis("model-inspect", { modelArtifact: modelId }, "production")).rejects.toMatchObject({ code: "missing_scope" });

    const savedScenario = await get("scenario", scenario.id);
    expect(savedScenario?.data.result).toEqual(preRestoreResult);
    const scenarioRequest = await prepareScenario(savedScenario, {}, "test");
    expect(scenarioRequest.input).toMatchObject({ modelArtifact: modelId, modelInputChecksum: fitted.inputChecksum });
    await expect(runAnalysis("scenario-simulate", { ...(scenarioRequest.input as Fields), baselineSnapshot: "another-snapshot" }, "test"))
      .rejects.toMatchObject({ code: "version_conflict" });
    expect(await runScenarioJob("scenario_simulate", scenarioRequest, "test")).toEqual(preRestoreResult);
    const reopenMs = Math.round(performance.now() - restoreStartedAt);
    process.stdout.write(`Meridian restore: ${targetName}, 156 synthetic weeks, ${backup.bytes} encrypted bytes, ${backup.fileCount} files, posterior SHA-256 ${posteriorHash}, input SHA-256 ${fitted.inputChecksum}, archive ${archiveMs} ms, restore ${restoreMs} ms, restore and reopened scenario ${reopenMs} ms, total ${Math.round(performance.now() - openedAt)} ms.\n`);
  } finally {
    await closeDatabase();
    vi.unstubAllEnvs();
    try {
      for (const name of [sourceName, targetName]) {
        for (let attempt = 0; ; attempt++) {
          try {
            await pool.query(`drop database if exists "${name}"`);
            break;
          } catch (error) {
            if (attempt >= 4 || (error as { code?: string }).code !== "55006") throw error;
            await delay(100);
          }
        }
      }
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 420_000);
