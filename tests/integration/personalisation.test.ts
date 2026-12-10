import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it } from "vitest"
import { closeDatabase } from "../../src/db/client"
import { get, history, type RecordData } from "../../src/db/store"
import {
  archivePersonalRecord, commitCustomFieldMigration, createPersonalRecord, patchPersonalRecord,
  previewCustomFieldMigration, readActionSettings, restorePersonalRecord,
} from "../../src/server/personalisation"

afterAll(closeDatabase)
const testDB = process.env.APP_MODE === "test" && Boolean(process.env.DATABASE_URL)
const namespaced = (prefix: string) => prefix + randomUUID().replaceAll("-", "").slice(0, 12)

describe.skipIf(!testDB)("Personlig opsætning i PostgreSQL", () => {
  it("G09 stores stable field ids, typed values and intact version history", async () => {
    const fieldId = namespaced("price-")
    const description = { kind: "custom_field", entityType: "action", fieldId, name: "Pris", type: "currency", currency: "DKK" }
    const key = namespaced("field-key")
    const setting = await createPersonalRecord("setting", description, { key })
    expect(await createPersonalRecord("setting", description, { key })).toMatchObject({ id: setting.id, version: 1 })
    await expect(createPersonalRecord("setting", { ...description, name: "Dublet" }, { key })).rejects.toMatchObject({ code: "idempotency_conflict" })
    const action = await createPersonalRecord("action", { title: "Undersøg pris", customFields: { [fieldId]: "125.67" } })
    expect(action.data.customFields).toMatchObject({ [fieldId]: { amount: "125.67", currency: "DKK" } })
    const renamed = await patchPersonalRecord("setting", setting.id, 1, { name: "Kendte omkostninger" })
    expect(renamed.data).toMatchObject({ fieldId, name: "Kendte omkostninger" })
    expect((await get("action", action.id))?.data.customFields).toMatchObject({ [fieldId]: { amount: "125.67", currency: "DKK" } })
    expect((await history("setting", setting.id)).map((version) => version.data.name))
      .toEqual(["Kendte omkostninger", "Pris"])
    await expect(patchPersonalRecord("action", action.id, 1, { customFields: { [fieldId]: { amount: "100", currency: "USD" } } }))
      .rejects.toMatchObject({ code: "validation_error" })
    expect((await get("action", action.id))?.version).toBe(1)
  })

  it("applies the Settings form's derived id and nested numeric validation", async () => {
    const suffix = namespaced("qa")
    const field = await createPersonalRecord("setting", { name: `Månedlig pris ${suffix}`, fieldId: "", type: "decimal",
      kind: "custom_field", entityType: "action", validation: { min: "0", max: "1000" } })
    expect(field.data).toMatchObject({ fieldId: `maanedlig-pris-${suffix}`,
      validation: { min: "0", max: "1000" } })
    await expect(createPersonalRecord("action", { title: "Prisregulering", customFields: { [String(field.data.fieldId)]: "1001" } }))
      .rejects.toMatchObject({ code: "validation_error" })
  })

  it("G09 previews failed conversions, rejects stale preview and migrates archived rows in one transaction", async () => {
    const fieldId = namespaced("effort-")
    const setting = await createPersonalRecord("setting", { kind: "custom_field", entityType: "action", fieldId, name: "Indsats", type: "text", maxLength: 60 })
    const first = await createPersonalRecord("action", { title: "Bedøm indsats", customFields: { [fieldId]: "12,5" } })
    const second = await createPersonalRecord("action", { title: "Bedøm indsats igen", customFields: { [fieldId]: "ukendt" } })
    await expect(patchPersonalRecord("setting", setting.id, 1, { type: "decimal" }))
      .rejects.toMatchObject({ code: "field_migration_required" })
    const target = { type: "decimal" }
    const failed = await previewCustomFieldMigration(setting, { version: 1, target })
    expect(failed).toMatchObject({ valid: false, failures: 1 })
    expect(failed.rows.find((row) => row.id === second.id)).toMatchObject({ before: "ukendt", after: null })
    await expect(commitCustomFieldMigration(setting, { version: 1, target, previewToken: failed.token }, namespaced("failed-")))
      .rejects.toMatchObject({ code: "migration_blocked" })
    expect((await get("setting", setting.id))?.data.type).toBe("text")
    const corrected = await patchPersonalRecord("action", second.id, 1, { customFields: { [fieldId]: "7,75" } })
    const archived = await archivePersonalRecord("action", second.id, corrected.version)
    const preview = await previewCustomFieldMigration(setting, { version: 1, target })
    expect(preview).toMatchObject({ valid: true, failures: 0, archivedRows: 1 })
    expect(preview.rows.find((row) => row.id === first.id)).toMatchObject({ before: "12,5", after: "12.5" })
    await patchPersonalRecord("action", first.id, 1, { title: "Justér indsats" })
    await expect(commitCustomFieldMigration(setting, { version: 1, target, previewToken: preview.token }, namespaced("stale-")))
      .rejects.toMatchObject({ code: "preview_conflict" })
    const final = await previewCustomFieldMigration(setting, { version: 1, target })
    const input = { version: 1, target, previewToken: final.token }
    const key = namespaced("commit-")
    const committed = await commitCustomFieldMigration(setting, input, key)
    expect(committed.setting).toMatchObject({ version: 2, data: { type: "decimal", fieldId } })
    expect(committed.setting.data.maxLength).toBeUndefined()
    expect(committed.updatedRows).toBe(2)
    const newField = await get("setting", setting.id)
    expect(await commitCustomFieldMigration(newField!, input, key)).toEqual(committed)
    const archivedAfter = await get("action", second.id)
    expect(archivedAfter).toMatchObject({ archivedAt: archived.archivedAt, data: { customFields: { [fieldId]: "7.75" } } })
    expect((await history("action", second.id))[1].data.customFields).toMatchObject({ [fieldId]: "7,75" })
    await expect(restorePersonalRecord("setting", setting.id, 2, 1)).rejects.toMatchObject({ code: "field_migration_required" })
    expect(await restorePersonalRecord("action", second.id, archivedAfter!.version)).toMatchObject({ archivedAt: null })
  })

  it("G09 validates relations and prevents silent changes to referenced rule fields", async () => {
    const fieldId = namespaced("campaign-")
    const field = await createPersonalRecord("setting", { kind: "custom_field", entityType: "action",
      fieldId, name: "Kampagne", type: "relation", relationKind: "campaign" })
    const campaign = await createPersonalRecord("campaign", { name: "Sommerkampagne" })
    const action = await createPersonalRecord("action", { title: "Se kampagne", customFields: { [fieldId]: campaign.id } })
    expect(action.data.customFields).toMatchObject({ [fieldId]: { id: campaign.id, kind: "campaign" } })
    await expect(patchPersonalRecord("action", action.id, 1, { customFields: { [fieldId]: randomUUID() } }))
      .rejects.toMatchObject({ code: "validation_error" })
    const rule = await createPersonalRecord("setting", {
      name: "Datagrænse", kind: "rule", rule: "source_quality", active: true, fieldIds: [fieldId], severity: "critical",
    })
    expect(readActionSettings([rule])).toMatchObject({ rules: { source_quality: { active: true, version: 1, severity: "critical" } } })
    await expect(archivePersonalRecord("setting", field.id, 1)).rejects.toMatchObject({ code: "referenced_field" })
    const disabled = await patchPersonalRecord("setting", rule.id, rule.version, { active: false })
    expect(readActionSettings([disabled])).toMatchObject({ rules: { source_quality: { active: false, version: 2 } } })
    await archivePersonalRecord("setting", field.id, 1)
    expect((await get("action", action.id))?.data.customFields).toMatchObject({ [fieldId]: { id: campaign.id } })
  })

  it("G11 restores views and table settings after a separate read, with safe routes and validated figures", async () => {
    const layout = await createPersonalRecord("setting", {
      name: "Fokus", kind: "layout", route: "overview", metrics: ["spend"], active: true,
      widgets: [{ id: "trend", visible: true, size: "wide" }, { id: "sources", visible: false, size: "narrow" }],
    })
    const view = await createPersonalRecord("setting", { name: "Vinter", kind: "view", route: "/budget",
      filters: { from: "2027-01-01", to: "2027-01-28", product: "day_ticket", market: "" }, layoutId: layout.id })
    expect((await get("setting", view.id))?.data).toMatchObject({
      route: "budget", filters: { from: "2027-01-01", to: "2027-01-28", product: "day_ticket" }, layoutId: layout.id,
    })
    const table = await createPersonalRecord("setting", {
      name: "Budgetkolonner", kind: "table_view", route: "budget", filters: { product: "day_ticket", compareFrom: "", compareTo: "" },
      sorting: [{ id: "budget", desc: true }], columns: { budget: true, market: false },
    })
    expect((await get("setting", table.id))?.data).toMatchObject({
      sorting: [{ id: "budget", desc: true }], columns: { budget: true, market: false },
    })
    await expect(createPersonalRecord("setting", { name: "Ugyldig", kind: "view", route: "//outside.invalid", filters: {} })).rejects.toThrow()
    const category = await createPersonalRecord("setting", { name: "Plakat", kind: "category", dimension: "channel", value: namespaced("print-") })
    await expect(patchPersonalRecord("setting", category.id, 1, { value: "erstatning" })).rejects.toMatchObject({ code: "validation_error" })
    const days = await createPersonalRecord("setting", { name: "Prognose", kind: "budget_policy", minCompleteDays: 10 })
    expect((await get("setting", days.id))?.data.minCompleteDays).toBe(10)
    await archivePersonalRecord("setting", days.id, days.version)
  })

  it("G24 pins an edited publication policy version until the plan explicitly adopts a newer version", async () => {
    const initialPolicy = { version: 1, name: "Lokal testregel", minimum: [2, 3], recommended: [7, 14],
      defaultLeadDays: 14, provenance: "Internt kalendergrundlag" }
    const rule = await createPersonalRecord("setting", { kind: "seo_policy", name: "Testregel", channel: "ads", policy: initialPolicy })
    const plan = await createPersonalRecord("seo_plan", {
      name: "Intern publiceringsplan", url: "https://www.akvarium.example/billetter",
      campaignStart: "2027-02-01", channels: ["ads"], plannedDate: "2027-01-20",
    })
    expect(plan.data.policies).toMatchObject({ ads: { version: expect.any(Number), minimum: [2, 3] } })
    await patchPersonalRecord("setting", rule.id, rule.version, { policy: { ...initialPolicy, minimum: [2, 4] } })
    const moved = await patchPersonalRecord("seo_plan", plan.id, plan.version, { campaignStart: "2027-03-01" })
    expect(moved.data.policies).toEqual(plan.data.policies)
    const refreshed = await patchPersonalRecord("seo_plan", moved.id, moved.version, { useLatestPolicies: true })
    expect(refreshed.data.policies).toMatchObject({ ads: { minimum: [2, 4] } })
    expect(refreshed.data.policies).not.toEqual(moved.data.policies)
    const currentRule = await get("setting", rule.id)
    await archivePersonalRecord("setting", rule.id, currentRule!.version)
  })

  it("G18 guarantees an explicit relation for overlapping budget plans", async () => {
    const shared = { name: "Ramme", budget: "10000", from: "2025-01-01", to: "2025-01-31", currency: "DKK",
      market: namespaced("market-") }
    const parent = await createPersonalRecord("budget", { ...shared, costType: "total" })
    const childData = { ...shared, name: "Medier", budget: "3000", costType: "media" }
    await expect(createPersonalRecord("budget", childData)).rejects.toMatchObject({ code: "overlapping_budget" })
    const child = await createPersonalRecord("budget", { ...childData, parentId: parent.id })
    await expect(archivePersonalRecord("budget", parent.id, parent.version)).rejects.toMatchObject({ code: "referenced_budget" })
    await archivePersonalRecord("budget", child.id, child.version)
    await archivePersonalRecord("budget", parent.id, parent.version)
  })

  it("combines model configuration and hard limits without storing provider secrets", async () => {
    const config = await createPersonalRecord("setting", { kind: "ai", name: "Personlig AI", provider: "none",
      instructions: "Vis forskellen på observeret og estimeret effekt.", maxInputTokens: 6000, dailyTokenLimit: 12000, apiKey: "fixture-secret" })
    expect(config.data).toMatchObject({ provider: "none", maxInputTokens: 6000, dailyTokenLimit: 12000 })
    expect(config.data.apiKey).toBeUndefined()
    await expect(patchPersonalRecord("setting", config.id, 1, { maxOutputTokens: 99999 })).rejects.toThrow()
  })
})

describe("Regler fra personlige indstillinger", () => {
  it("uses latest active declaration and preserves symbolic rule versions", () => {
    const record = (version: number, data: Record<string, unknown>) => ({ kind: "setting", archivedAt: null, version, data }) as RecordData
    expect(readActionSettings([
      record(4, { kind: "rule", rule: "budget_overrun", active: true, thresholds: { absoluteBudgetOverrun: "2500", relativeBudgetOverrun: 0.2 } }),
      record(2, { kind: "rule", rule: "budget_overrun", active: false, thresholds: { absoluteBudgetOverrun: "99999" } }),
      record(1, { kind: "action_policy", relativeBudgetOverrun: 0.05 }),
    ])).toMatchObject({ absoluteBudgetOverrun: "2500", relativeBudgetOverrun: 0.2,
      rules: { budget_overrun: { active: true, version: 4 } } })
  })
})
