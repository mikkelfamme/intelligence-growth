import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { Pool } from "pg";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, connection } from "../../src/db/client";
import { readBusiness, readCoverage, readMedia } from "../../src/db/facts";
import { sourceRuns } from "../../src/db/schema";
import { apiRequest } from "../../src/server/api";
import { importObservedExtracts, listObservedExtracts } from "../../src/server/observed-import";

const base = "http://127.0.0.1:47622";
const token = randomBytes(32).toString("base64url");
const date = "2026-10-24";
const observed = "2026-10-27T10:00:00Z";
const providerAccount = "1234567890";
const evidence = "Syntetisk test af et dagsudtræk med dokumenteret scope";
const mediaRow = {
  source: "google_ads", accountId: providerAccount, date, sourceTimezone: "Europe/Copenhagen",
  campaignId: "123", campaignName: "Prøvekampagne", grain: "campaign", channel: "search",
  spend: "48.723467", currency: "DKK", impressions: 750, clicks: 35,
};
const webRow = {
  source: "ga4", accountId: "34567", date, sourceTimezone: "Europe/Copenhagen",
  outcomeType: "observed_web", currency: "DKK", orders: null, revenue: null, scans: null,
  sessions: 19, observedTransactions: 2, observedRevenue: "52.30",
};
const paidExtract = {
  provider: "google_ads", accountId: providerAccount, from: date, to: date, observedAt: observed,
  coverage: "complete", evidence, facts: { media: [mediaRow] },
};
const webExtract = {
  provider: "ga4", accountId: webRow.accountId, from: date, to: date, observedAt: observed,
  coverage: "complete", evidence, facts: { business: [webRow] },
};
const packageFor = (...extracts: unknown[]) => ({ schemaVersion: "1.0", extracts });

afterEach(() => vi.unstubAllEnvs());
afterAll(closeDatabase);

async function workspace(run: () => Promise<void>) {
  const name = "growth_observed_" + randomUUID().replaceAll("-", "");
  const database = new URL(process.env.DATABASE_URL!);
  const admin = new Pool({ connectionString: database.href });
  database.pathname = `/${name}`;
  try {
    await admin.query(`create database "${name}"`);
    vi.stubEnv("DATABASE_URL", database.href);
    vi.stubEnv("APP_MODE", "development");
    vi.stubEnv("APP_BASE_URL", base);
    vi.stubEnv("GROWTH_DESKTOP_PROFILE", "workspace");
    vi.stubEnv("GROWTH_DESKTOP_TOKEN", token);
    await promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/migrate.ts"]);
    await run();
  } finally {
    try {
      await closeDatabase();
      await admin.query(`drop database if exists "${name}"`);
    } finally {
      await admin.end();
    }
  }
}

function call(input?: unknown, access = { cookie: true, origin: base }) {
  const headers = new Headers();
  if (access.cookie) headers.set("Cookie", `growth-desktop=${token}`);
  if (input !== undefined) {
    headers.set("Content-Type", "application/json");
    headers.set("Origin", access.origin);
  }
  return apiRequest(new Request(`${base}/api/v1/imports/observed`, {
    headers, method: input === undefined ? "GET" : "POST",
    body: input === undefined ? undefined : JSON.stringify(input),
  }), ["imports", "observed"]);
}

describe("provider extracts in the private workspace", () => {
  it("requires a private workspace and rejects demo or test storage", async () => {
    for (const mode of ["demo", "test"]) {
      vi.stubEnv("APP_MODE", mode);
      await expect(importObservedExtracts(packageFor(paidExtract))).rejects.toMatchObject({ code: "observed_import_private_only" });
      await expect(listObservedExtracts()).rejects.toMatchObject({ code: "observed_import_private_only" });
    }
  });

  it("authenticates owners and publishes exact measured facts once across concurrent retries", async () => {
    await workspace(async () => {
      const input = packageFor(paidExtract, webExtract);
      expect((await call(input, { cookie: false, origin: base })).status).toBe(401);
      expect((await call(input, { cookie: true, origin: "https://other.example" })).status).toBe(403);
      const results = await Promise.all([call(input), call(input)]);
      expect(results.map(response => response.status)).toEqual([201, 201]);
      const [first, second] = await Promise.all(results.map(response => response.json()));
      expect(first.data).toEqual(second.data);
      expect(first.data).toMatchObject({ source: "provider_extract", liveVerified: false, rows: 2 });
      const { db } = await connection();
      expect(await db.select().from(sourceRuns)).toHaveLength(2);
      expect(await readMedia()).toMatchObject([{ spend: "48.72346700", currency: "DKK", accountId: providerAccount }]);
      expect(await readBusiness()).toMatchObject([{ observedRevenue: "52.30000000", orders: null, revenue: null, outcomeType: "observed_web" }]);
      expect((await readCoverage({ source: "ga4" }))[0]).toMatchObject({ fields: { source: "provider_extract", liveVerified: false } });
      const history = await call();
      expect(history.status).toBe(200);
      expect((await history.json()).data.items).toEqual(expect.arrayContaining(first.data.extracts));
    });
  });

  it("keeps date gaps explicit and preserves complete partitions when partial facts arrive later", async () => {
    await workspace(async () => {
      await importObservedExtracts(packageFor(paidExtract));
      const partial = {
        ...paidExtract, observedAt: "2026-10-28T10:00:00Z", coverage: "partial",
        facts: { media: [{ ...mediaRow, spend: "11" }] },
      };
      const second = await importObservedExtracts(packageFor(partial));
      expect(second.extracts[0].coverage).toBe("partial");
      expect(await readMedia()).toMatchObject([{ spend: "48.72346700", quality: "ok" }]);
      const nextDate = "2026-10-26";
      const third = await importObservedExtracts(packageFor({
        ...paidExtract, to: nextDate, facts: { media: [mediaRow, { ...mediaRow, date: nextDate }] },
      }));
      expect(third.extracts[0]).toMatchObject({ coverage: "partial", coveredTo: nextDate, missingDates: ["2026-10-25"] });
      expect((await readMedia()).map(row => row.date)).toEqual([date, nextDate]);
    });
  });

  it("rolls back a full package if a later source has duplicate identities", async () => {
    await workspace(async () => {
      const duplicated = {
        ...paidExtract, facts: { media: [{ ...mediaRow, externalId: "one" }, { ...mediaRow, externalId: "two" }] },
      };
      await expect(importObservedExtracts(packageFor(webExtract, duplicated))).rejects.toMatchObject({ code: "invalid_grain" });
      expect((await listObservedExtracts()).items).toEqual([]);
      expect(await readBusiness()).toEqual([]);
    });
  });

  it("validates closure, scope, provenance and data classification before opening the database", async () => {
    vi.stubEnv("APP_MODE", "development");
    for (const rejected of [
      { ...paidExtract, accountId: "9999999999" },
      { ...paidExtract, observedAt: "2026-10-24T12:00:00Z" },
      { ...paidExtract, evidence: "Fuld rapport til guest@example.test" },
      { ...paidExtract, facts: { media: [mediaRow], events: [] } },
      { ...paidExtract, facts: { media: [{ ...mediaRow, funding: "grant" }] } },
      { ...webExtract, facts: { business: [{ ...webRow, revenue: "52.30" }] } },
    ]) {
      await expect(importObservedExtracts(packageFor(rejected))).rejects.toMatchObject({ code: "invalid_observed_extract" });
    }
  });
});
