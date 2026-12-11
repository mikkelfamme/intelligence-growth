import { readFile } from "node:fs/promises";
import { afterAll, expect, test } from "vitest";
import { closeDatabase, connection } from "../../src/db/client";
import { create, get, history } from "../../src/db/store";

afterAll(closeDatabase);

test.skipIf(process.env.APP_MODE !== "test" || !process.env.DATABASE_URL)("flytter Google Ads-ændringer fra det gamle person-id til <tilstand>-owner og bevarer revisionssporet", async () => {
  const change = { provider: "google_ads", connectionId: "00000000-0000-4000-8000-000000000001", state: "prepared", change: { kind: "budget" } };
  const legacy = await create("external_change", { ...change, ownerId: "test-ane" }, { actor: "test-ane" });
  const iap = await create("external_change", { ...change, ownerId: "iap-1001" }, { actor: "iap-1001" });
  const current = await create("external_change", { ...change, ownerId: "test-owner" }, { actor: "test-owner" });
  const other = await create("action", { title: "Ikke en ændring", ownerId: "test-ane" });

  const migration = await readFile(new URL("../../src/db/migrations/0004_neutral_owner.sql", import.meta.url), "utf8");
  const { pool } = await connection();
  await pool.query(migration);
  await pool.query(migration);

  const moved = await get("external_change", legacy.id);
  expect(moved).toMatchObject({ version: 2, data: { ...change, ownerId: "test-owner" } });
  expect(await history("external_change", legacy.id)).toMatchObject([
    { version: 2, actor: "migration:neutral-owner", data: moved?.data },
    { version: 1, actor: "test-ane", data: { ownerId: "test-ane" } },
  ]);
  expect(await get("external_change", iap.id)).toEqual(iap);
  expect(await get("external_change", current.id)).toEqual(current);
  expect(await get("action", other.id)).toEqual(other);
  const defaults = await pool.query<{ value: string }>("select column_default as value from information_schema.columns where table_name = 'growth_owner' and column_name = 'display_name'");
  expect(defaults.rows[0]?.value).toBe("'Ejer'::text");
});
