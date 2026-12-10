import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it } from "vitest"
import { closeDatabase } from "../../src/db/client"
import { publishSnapshot } from "../../src/db/facts"
import { create, patch } from "../../src/db/store"
import { dateAdd } from "../../src/domain/metrics"
import { forecastFor, metricBreakdown, scopeFacts } from "../../src/server/marketing"

afterAll(closeDatabase)
const testDB = process.env.APP_MODE === "test" && Boolean(process.env.DATABASE_URL)
const from = "2026-04-01"
const to = "2026-04-30"
const ruleDate = "2026-04-10"

describe.skipIf(!testDB)("Budgetberegning med lagrede faktarækker", () => {
  it("G18 scopes by account, version and complete days and withholds unknown cost types", async () => {
    const id = randomUUID()
    const source = `fixture-${id}`
    const account = `account-${id}`
    const market = `market-${id}`
    const channel = `Search ${id}`
    const dates = Array.from({ length: 10 }, (_, index) => dateAdd(from, index))
    const shared = { source, market, channel, product: "day_ticket", campaignId: `campaign-${id}`, currency: "DKK" }
    await publishSnapshot(source, { start: from, end: ruleDate }, {
      media: dates.flatMap((date) => [
        { ...shared, accountId: account, date, spend: "4000" },
        { ...shared, accountId: `excluded-${id}`, date, spend: "1237" },
      ]),
    })
    const budget = await create("budget", {
      name: "Scopet facit", budget: "100000", from, to, currency: "DKK", channel, accountId: account, market, product: "day_ticket", costType: "media",
    })
    const result = await forecastFor(budget, "test", { completeThrough: ruleDate })
    expect(result).toMatchObject({ spend: "40000", projectedTotal: "120000", paceRatio: "1.2", coverage: "complete" })
    const revised = await patch("budget", budget.id, budget.version, { budget: "120000", commitments: [{ amount: "5000", includedInSpend: false }] })
    expect(await forecastFor(revised, "test", { completeThrough: ruleDate })).toMatchObject({
      paceRatio: "1", remainingBudget: "80000", disposableRemaining: "75000", remainingDailyAllowance: "3750",
    })
    const production = await patch("budget", budget.id, revised.version, { costType: "production" })
    expect(await forecastFor(production, "test", { completeThrough: ruleDate })).toMatchObject({
      spend: null, disposableRemaining: null, projectedTotal: null, reason: "unsupported_dimension", unsupportedDimension: "costType",
    })
  })

  it("G13 / G14 excludes known different channels and preserves a known subtotal when data are partial", async () => {
    const id = randomUUID()
    const accountId = `account-${id}`
    const channel = `Outdoor ${id}`
    const source = `fixture-${id}`
    const shared = { source, accountId, date: from, channel, currency: "DKK" }
    await publishSnapshot(source, { start: from, end: dateAdd(from, 1) }, {
      media: [{ ...shared, spend: "999", impressions: 2000 }],
    }, { coverage: "partial", missingDates: [dateAdd(from, 1)] })
    const noMapping = await scopeFacts({ from, to: from, channel, product: "day_ticket" }, "test", { accountId })
    expect(noMapping.metrics.spend).toMatchObject({ value: null, reason: "unsupported_dimension" })
    const partial = await scopeFacts({ from, to: dateAdd(from, 1), channel }, "test", { accountId })
    expect(partial.metrics.spend).toMatchObject({ value: null, observedSubtotal: "999", coverage: "partial" })
  })
  it("calculates CPA / ROAS from one matching platform and maintains separate attribution definitions", async () => {
    const id = randomUUID()
    const source = `fixture-${id}`
    const accountId = `account-${id}`
    const shared = { source, accountId, date: from, currency: "DKK" }
    const definition = { ...shared, conversionAction: "ticket_purchase", dateBasis: "interaction", attributionWindow: "7d" }
    await publishSnapshot(source, { start: from, end: from }, {
      media: [
        { ...shared, spend: "1000", grain: "account" },
        { ...shared, campaignId: "primary", spend: "600", grain: "campaign" },
        { ...shared, campaignId: "secondary", spend: "400", grain: "campaign" },
      ],
      attribution: [
        { ...definition, count: "20", value: "1500", grain: "account" },
        { ...definition, count: "12", value: "900", grain: "campaign", campaignId: "primary" },
        { ...definition, count: "8", value: "600", grain: "campaign", campaignId: "secondary" },
        { ...definition, count: "50", value: "7500", attributionWindow: "28d", grain: "account" },
      ],
    })
    const result = await metricBreakdown({ from, to: from }, "test")
    const rates = result.platformAttribution.filter((group) => group.accountId === accountId)
    expect(rates.find((group) => group.window === "7d")).toMatchObject({ type: "platform_attributed",
      conversions: { value: "20" }, cpa: { value: "50" }, roas: { value: "1.5" },
    })
    expect(rates.find((group) => group.window === "28d")).toMatchObject({ conversions: { value: "50" }, roas: { value: "7.5" } })
  })

})
