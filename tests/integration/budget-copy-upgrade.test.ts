import { readFile } from "node:fs/promises";
import { afterAll, expect, test } from "vitest";
import { closeDatabase, connection } from "../../src/db/client";
import { archive, create, get, history } from "../../src/db/store";

afterAll(closeDatabase);

test.skipIf(process.env.APP_MODE !== "test" || !process.env.DATABASE_URL)("opgraderer automatisk budgettekst og bevarer brugerens rettelser og historik", async () => {
  const objectTitle = "Billetkampagne til jul";
  const oldIssue = objectTitle + " overskrider begge tærskler for det nuværende forbrugstempo.";
  const oldAdvice = "Gennemgå bindinger, kanalfordeling og et alternativt scenarie.";
  const recorded = { objectTitle, title: "Budgettet ligger til at blive overskredet", rule: "budget_overrun", origin: "rule",
    description: oldIssue, issue: oldIssue, recommendation: oldAdvice, status: "investigating", note: "Mit eget notat",
    evidence: { budget: "10000", projectedTotal: "17000", currency: "DKK" } };
  const untouched = await create("action", recorded, { actor: "worker" });
  const edited = await create("action", { ...recorded, description: "Min egen forklaring", recommendation: "Min egen aftale" });
  const manual = await create("action", { ...recorded, origin: "manual" });
  const old = await create("action", recorded, { actor: "worker" });
  const archived = await archive("action", old.id, old.version);

  const migration = await readFile(new URL("../../src/db/migrations/0003_action_budget_copy.sql", import.meta.url), "utf8");
  const { pool } = await connection();
  await pool.query(migration);
  await pool.query(migration);

  const updated = await get("action", untouched.id);
  expect(updated).toMatchObject({ id: untouched.id, version: 2, data: {
    description: expect.stringContaining("Skønnet for Billetkampagne til jul ligger over den planlagte ramme."),
    recommendation: "Tjek det aktuelle dagsbudget i annoncekontoen og overvej, om den planlagte ramme skal justeres.",
    status: recorded.status, note: recorded.note, evidence: recorded.evidence,
  } });
  expect(updated?.data.issue).toBe(updated?.data.description);
  expect(await get("action", edited.id)).toMatchObject({ version: 2, data: { description: "Min egen forklaring", recommendation: "Min egen aftale", note: recorded.note } });
  expect(await get("action", manual.id)).toEqual(manual);
  expect(await get("action", archived.id)).toEqual(archived);
  expect(await history("action", untouched.id)).toMatchObject([
    { version: 2, actor: "migration:budget-copy", data: updated?.data },
    { version: 1, actor: "worker", data: recorded },
  ]);
});
