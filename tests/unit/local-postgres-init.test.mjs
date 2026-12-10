import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeDatabase } from "../../scripts/local-postgres-init.mjs";

const folders = [];
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "growth-postgres-init-"));
  folders.push(directory);
  return {
    directory, data: join(directory, "postgres-data"), postgresBin: join(directory, "PostgreSQL bin"),
    password: "temporary test password", cwd: directory, env: { PATH: "fixture" },
    signal: new AbortController().signal,
  };
}

async function createCluster(data, version = "18") {
  await mkdir(join(data, "global"), { recursive: true });
  await writeFile(join(data, "PG_VERSION"), version + "\n");
  await writeFile(join(data, "global", "pg_control"), "control fixture");
}

afterEach(async () => {
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })));
});

describe("Local PostgreSQL startup", () => {
  it.each([false, true])("initializes in the canonical path when the target exists: %s", async (exists) => {
    const options = await fixture();
    const { data, directory, postgresBin, password, cwd, env, signal } = options;
    if (exists) await mkdir(data);
    const execute = vi.fn(async (program, args, actualOptions) => {
      const secret = args[5];
      expect(program).toBe(join(postgresBin, process.platform === "win32" ? "initdb.exe" : "initdb"));
      expect(args).toEqual([
        "-D", data, "--username", "growth", "--pwfile", secret, "--auth", "scram-sha-256", "--encoding", "UTF8", "--locale", "C",
      ]);
      expect(actualOptions).toEqual({ cwd, env, signal, stage: "Oprettelse af den lokale database" });
      expect(dirname(dirname(secret))).toBe(directory);
      expect(await readFile(secret, "utf8")).toBe(password + "\n");
      expect(args).not.toContain(password);
      await createCluster(data);
    });

    await initializeDatabase({ ...options, execute });

    expect(execute).toHaveBeenCalledOnce();
    expect(await readFile(join(data, "PG_VERSION"), "utf8")).toBe("18\n");
    expect(await readdir(directory)).toEqual(["postgres-data"]);
  });

  it("reuses a complete PostgreSQL 18 cluster without writing to it", async () => {
    const options = await fixture();
    await createCluster(options.data);
    const execute = vi.fn();

    await initializeDatabase({ ...options, execute });

    expect(execute).not.toHaveBeenCalled();
    expect(await readFile(join(options.data, "global", "pg_control"), "utf8")).toBe("control fixture");
    expect(await readdir(options.directory)).toEqual(["postgres-data"]);
  });

  it("preserves a cluster from another PostgreSQL version", async () => {
    const options = await fixture();
    await createCluster(options.data, "17");
    const execute = vi.fn();

    await expect(initializeDatabase({ ...options, execute })).rejects.toThrow(/PostgreSQL 18/);

    expect(execute).not.toHaveBeenCalled();
    expect(await readFile(join(options.data, "PG_VERSION"), "utf8")).toBe("17\n");
  });

  it.each(["PG_VERSION", "existing records"])("preserves an incomplete nonempty cluster with %s", async (file) => {
    const options = await fixture();
    await mkdir(options.data);
    await writeFile(join(options.data, file), "18\n");
    const execute = vi.fn();

    await expect(initializeDatabase({ ...options, execute })).rejects.toThrow(/ufuldstændig/);

    expect(execute).not.toHaveBeenCalled();
    expect(await readFile(join(options.data, file), "utf8")).toBe("18\n");
    expect(await readdir(options.directory)).toEqual(["postgres-data"]);
  });

  it("removes its password file after an interrupted initdb and retries an empty target", async () => {
    const options = await fixture();
    const controller = new AbortController();
    const error = Object.assign(new Error("initdb interrupted"), { code: "ABORT_ERR" });
    const execute = vi.fn().mockImplementationOnce(async () => {
      await mkdir(options.data);
      controller.abort(error);
      throw error;
    }).mockImplementationOnce(() => createCluster(options.data));

    await expect(initializeDatabase({ ...options, signal: controller.signal, execute })).rejects.toBe(error);
    expect(await readdir(options.directory)).toEqual(["postgres-data"]);
    expect(await readdir(options.data)).toEqual([]);
    await initializeDatabase({ ...options, execute });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(await readFile(join(options.data, "global", "pg_control"), "utf8")).toBe("control fixture");
    expect(await readdir(options.directory)).toEqual(["postgres-data"]);
  });

  it("reports an initdb permission failure without replacing the partial files it produced", async () => {
    const options = await fixture();
    const error = Object.assign(new Error("initdb access denied"), { code: "EPERM" });
    const execute = vi.fn(async () => {
      await mkdir(options.data);
      await writeFile(join(options.data, "PG_VERSION"), "18\n");
      throw error;
    });

    await expect(initializeDatabase({ ...options, execute })).rejects.toBe(error);
    expect(await readdir(options.directory)).toEqual(["postgres-data"]);
    await expect(initializeDatabase({ ...options, execute })).rejects.toThrow(/ufuldstændig/);

    expect(execute).toHaveBeenCalledOnce();
    expect(await readFile(join(options.data, "PG_VERSION"), "utf8")).toBe("18\n");
  });
});
