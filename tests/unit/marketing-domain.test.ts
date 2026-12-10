import { describe, expect, it } from "vitest"
import { businessDate, compareValues, completedPeriod, comparisonPeriod, mediaMetrics, netRevenue, attributedMetrics, type MediaRow } from "../../src/domain/metrics"
import { budgetEconomicImpact, budgetForecast, economicImpact, validateBudgetHierarchy } from "../../src/domain/budget"
import { describeBudgetPosition } from "../../src/domain/budget-position"
import { audienceDateWindow, audienceOverlap, audienceExportPreview, cohortValue, evaluateAudience, overlapById, recentDayTicketRule, type Profile } from "../../src/domain/audiences"
import { allocateFunnel, proposeClassification, readClassification, summarizeFunnel } from "../../src/domain/funnel"
import { publicationPolicies, seoDeadlines } from "../../src/domain/seo"
import { generateSignals, priorityScore, followUpDates, visibleActions } from "../../src/domain/actions"
import { calculateFormula } from "../../src/domain/formula"
import { customFieldSchema, customFieldDependencies, savedViewSchema, validateCustomValues, previewFieldMigration } from "../../src/domain/personal"

const media = (extra: Partial<MediaRow> = {}): MediaRow => ({
  source: "google", accountId: "g-01", date: "2027-01-05", spend: "1000", currency: "DKK", funding: "cash", ...extra,
})
const januaryBudget = {
  budget: "100000", spend: "40000", from: "2027-01-01", to: "2027-01-30", completeThrough: "2027-01-10",
}
const metadata = { asOf: "2027-02-10T10:00:00Z" }

it("explains actual budget variance separately from the estimate and accounts for commitments", () => {
  const input = { ...januaryBudget, spend: "86000", completeThrough: "2027-01-12",
    commitments: [{ amount: "6000", includedInSpend: false }] }
  const forecast = budgetForecast(input)
  const dates = { ...input, requestedThrough: input.completeThrough, currency: "DKK" }
  const copy = describeBudgetPosition(forecast, dates)
  expect(copy).toMatchObject({ differenceToPlan: "46000", dailyAmount: "444", remainingDays: 18, gap: false })
  expect(copy.description).toContain("86.000")
  expect(copy.description).toContain("40.000")
  expect(copy.projection).toContain("215.000")
  expect(copy.recommendation).toContain("444")
  expect(copy.recommendation).toContain("aftalte udgifter")
  const incomplete = describeBudgetPosition(forecast, { ...dates, requestedThrough: "2027-01-15" })
  expect(incomplete).toMatchObject({ gap: true, dailyAmount: null })
  expect(incomplete.recommendation).toContain("manglende dage")
})
const profile = (id: string, at: string, product = "day_ticket"): Profile => ({
  id, orders: [{ id: `order-${id}`, at, status: "paid", amount: "500", currency: "DKK", lines: [{ product, quantity: 1 }] }],
})

describe("Definitioner, dækning og periode", () => {
  it.each([[30000, "500"], [187500, "80"]])("N01–N02 CPM with %d impressions", (impressions, cpm) => {
    expect(mediaMetrics([media({ spend: "15000", impressions })]).cpm).toMatchObject({
      value: cpm, numerator: "15000", denominator: String(impressions), coverage: "complete",
    })
  })

  it("N03 ratio uses totals instead of averaging daily rates", () => {
    const result = mediaMetrics([media({ clicks: 10, impressions: 100 }), media({ date: "2027-01-06", clicks: 10, impressions: 1000 })])
    expect(Number(result.ctr.value)).toBeCloseTo(0.01818181818181818, 15)
    expect(result.ctr).toMatchObject({ numerator: "20", denominator: "1100", unit: "ratio" })
  })

  it("N04 distinguishes measured zero from an undefined ratio", () => {
    const result = mediaMetrics([media({ spend: "100", clicks: 0 })])
    expect(result.clicks.value).toBe("0")
    expect(result.cpc).toMatchObject({ value: null, reason: "zero_denominator", status: "not_applicable", denominator: "0" })
    expect(result.impressions).toMatchObject({ value: null, status: "missing" })
  })

  it("N05 keeps a known subtotal when a required source or a day is missing", () => {
    const result = mediaMetrics([media()], { requiredSources: ["google", "meta"] })
    expect(result.spend).toMatchObject({ value: null, observedSubtotal: "1000", coverage: "partial" })
    const partial = mediaMetrics([media(), media({ source: "meta", spend: "2000" })], { coverage: { google: "complete", meta: "partial" } })
    expect(partial.spend).toMatchObject({ value: null, observedSubtotal: "3000", coverage: "partial" })
  })

  it("N06 at account grain uses the account total exactly once", () => {
    const rows = [media(), media({ spend: "600", campaignId: "one" }), media({ spend: "400", campaignId: "two" })]
    expect(mediaMetrics(rows).spend.value).toBe("1000")
    expect(mediaMetrics(rows, { campaignId: "one" }).spend.value).toBe("600")
    expect(mediaMetrics(rows.slice(1)).spend.value).toBe("1000")
  })

  it("selects a campaign total or one compatible segment grain", () => {
    const campaign = media({ campaignId: "one", grain: "campaign", spend: "1000" })
    const sections = [
      media({ campaignId: "one", grain: "campaign_segment", device: "mobile", product: "day_ticket", spend: "600" }),
      media({ campaignId: "one", grain: "campaign_segment", device: "desktop", product: "membership", spend: "400" }),
    ]
    expect(mediaMetrics([campaign, ...sections]).spend.value).toBe("1000")
    expect(mediaMetrics([campaign, ...sections], { product: "day_ticket" }).spend.value).toBe("600")
    expect(mediaMetrics([campaign, sections[0]], { product: "day_ticket" }).spend)
      .toMatchObject({ value: null, observedSubtotal: "600", coverage: "partial" })
  })

  it("does not treat amount without a currency as DKK or require mappings from conflicting channels", () => {
    const result = mediaMetrics([media({ currency: undefined })], { currency: "DKK" })
    expect(result.spend).toMatchObject({ value: null, reason: "unknown_currency" })
    const grouped = mediaMetrics([
      media({ channel: "Search", product: "day_ticket" }),
      media({ accountId: "outdoor", channel: "Outdoor", currency: undefined }),
    ], { product: "day_ticket", channel: "Search", currency: "DKK", requiredSources: ["google"] })
    expect(grouped.spend).toMatchObject({ value: "1000", coverage: "complete" })
  })

  it("N09 indicates an unsupported dimension, and known exclusions can yield observed zero", () => {
    expect(mediaMetrics([media()], { product: "day_ticket" })).toMatchObject({
      unsupported: ["product"], spend: { value: null, status: "withheld", reason: "unsupported_dimension" },
    })
    expect(mediaMetrics([media({ product: "membership", campaignId: "membership" })], { product: "day_ticket" }).spend.value).toBe("0")
  })

  it("N10 keeps Grants credit separate from the cash total", () => {
    const rows = [media(), media({ funding: "grant_credit", currency: "USD", spend: "500" })]
    expect(mediaMetrics(rows).spend).toMatchObject({ value: null, reason: "incompatible_currency_and_funding" })
    expect(mediaMetrics(rows, { funding: "cash", currency: "DKK" }).spend.value).toBe("1000")
    expect(mediaMetrics(rows, { funding: "grant_credit", currency: "USD" }).spend.value).toBe("500")
  })

  it("N11 and N12 subtract refunds using the immutable input ledger", () => {
    const refund = [{ amount: "500" }]
    expect(netRevenue("500", refund)).toBe("0")
    expect(refund).toEqual([{ amount: "500" }])
    expect(netRevenue("500", [{ amount: "199.99" }, { amount: "0.01" }])).toBe("300")
    expect(() => netRevenue("100", "101")).toThrow(/overstiger/)
  })

  it("N25 baseline of zero leaves the percentage unknown", () => {
    expect(compareValues("0", "100")).toEqual({ absoluteChange: "100", relativeChange: null, reason: "zero_baseline" })
    expect(compareValues("100.01", "110.011")).toMatchObject({ absoluteChange: "10.001", relativeChange: "0.1" })
  })

  it("includes endpoints inside a Copenhagen calendar range", () => {
    const range = completedPeriod("2027-03-28T22:15:00Z", 28)
    expect(range).toEqual({ from: "2027-03-01", to: "2027-03-28" })
    expect(comparisonPeriod(range, "previous")).toEqual({ from: "2027-02-01", to: "2027-02-28" })
    const rows = ["2027-02-28", "2027-03-01", "2027-03-28", "2027-03-29"].map((date) => media({ date }))
    expect(mediaMetrics(rows, range).rowCount).toBe(2)
    expect(businessDate("2027-01-01T23:10:00Z")).toBe("2027-01-02")
  })

  it("keeps attribution actions, windows, date basis and matching source separate", () => {
    const spend = mediaMetrics([media()]).spend
    const common = { source: "google", action: "ticket", window: "7d", dateBasis: "interaction", conversions: "20", value: "1500", currency: "DKK" }
    const result = attributedMetrics(spend, [common, { ...common, window: "30d", value: "4050" }, { ...common, action: "membership", value: "3600" }], common)
    expect(result.type).toBe("platform_attributed")
    expect(result.cpa.value).toBe("50")
    expect(result.roas.value).toBe("1.5")
    expect(attributedMetrics(spend, [{ ...common, currency: "USD" }], common).roas.status).toBe("withheld")
  })

  it("does not treat unlike impression and click measurements as one rate", () => {
    const result = mediaMetrics([
      media({ impressions: 2500, clicks: 15, clickDefinition: "all_clicks", impressionDefinition: "rendered" }),
      media({ date: "2027-01-06", impressions: 1250, clicks: 4, clickDefinition: "link_click", impressionDefinition: "served" }),
    ])
    expect(result.cpm.reason).toBe("incompatible_measurement")
    expect(result.cpc.reason).toBe("incompatible_measurement")
    expect(result.ctr.reason).toBe("incompatible_measurement")
  })
})

describe("Budget, klassifikation og anbefalinger", () => {
  it("N07 projects a budget with equal calendar-day weights", () => {
    const result = budgetForecast(januaryBudget)
    expect(Number(result.plannedToDate)).toBeCloseTo(33333.3333333333, 8)
    expect(result).toMatchObject({
      projectedTotal: "120000", paceRatio: "1.2", remainingBudget: "60000",
      disposableRemaining: "60000", remainingDailyAllowance: "3000", elapsedActiveDays: 10,
    })
  })

  it("N08 closes a horizon without dividing by zero", () => {
    const result = budgetForecast({ ...januaryBudget, completeThrough: "2027-01-31" })
    expect(result).toMatchObject({
      status: "completed", remainingDailyAllowance: null, reason: "no_remaining_weight", projectedTotal: "40000",
    })
  })

  it("N09 refuses product to account budget comparison", () => {
    const result = budgetForecast({ ...januaryBudget, budgetScope: { product: "day_ticket" }, spendScope: { accountId: "g-01" } })
    expect(result).toMatchObject({ status: "not_calculable", reason: "unsupported_dimension", projectedTotal: null, paceRatio: null })
  })

  it("respects weighted days, included binding costs and exhausted budget", () => {
    const result = budgetForecast({
      budget: "100", spend: "110", from: "2027-01-01", to: "2027-01-04", completeThrough: "2027-01-02", minCompleteDays: 1,
      weights: { "2027-01-01": 0, "2027-01-02": 1, "2027-01-03": 0, "2027-01-04": 4 },
      commitments: [{ amount: "15", includedInSpend: true }, { amount: "5", includedInSpend: false }],
    })
    expect(result).toMatchObject({ projectedTotal: "550", plannedToDate: "20", remainingBudget: "-10",
      disposableRemaining: "-15", outstandingCommitments: "5", elapsedActiveDays: 1, overspend: "10" })
    expect(result.days.map((entry) => entry.allowance)).toEqual([null, null, "0", "0"])
  })

  it("separates incomplete coverage from insufficient complete active days", () => {
    expect(budgetForecast({ ...januaryBudget, coverage: "partial" })).toMatchObject({
      projectedTotal: null, observedSpend: "40000", remainingBudget: null, reason: "incomplete_source",
    })
    expect(budgetForecast({ ...januaryBudget, completeThrough: "2027-01-03" })).toMatchObject({
      projectedTotal: null, reason: "insufficient_complete_active_days",
    })
  })

  it("requires parent references for overlapping budget plans and never doubles the root budget", () => {
    const root = { id: "all", from: "2027-01-01", to: "2027-01-30", amount: "1000", scope: { currency: "DKK" } }
    const child = { ...root, id: "p1", parentId: "all", amount: "300", scope: { currency: "DKK", product: "day_ticket" } }
    expect(validateBudgetHierarchy([root, child])).toEqual({ rootIds: ["all"], total: "1000" })
    expect(() => validateBudgetHierarchy([root, { ...child, parentId: null }])).toThrow(/Overlappende/)
  })

  it("G19 distinguishes hypothetical, measured cost changes and estimated margin", () => {
    expect(economicImpact({ identifiedSpend: "40000", addressableSpend: "10000", hypotheticalSaving: "2500", assumptions: ["Fast ugefordeling"] }))
      .toMatchObject({ documentedSaving: null, netContributionChange: null })
    expect(economicImpact({ observedSpendChange: "-5000", estimatedMarginChange: "-7000" }))
      .toMatchObject({ documentedSaving: "5000", netContributionChange: "-2000" })
    expect(() => economicImpact({ hypotheticalSaving: "2500" })).toThrow(/antagelser/)
    expect(budgetEconomicImpact({ observedSpendChange: "-5000" }))
      .toMatchObject({ observedSpendChange: null, documentedSaving: null, netContributionChange: null })
    expect(budgetEconomicImpact({ observedSpendChange: "-5000", observedSpendEvidence: "Afstemt udgift" }))
      .toMatchObject({ observedSpendChange: "-5000", documentedSaving: "5000", netContributionChange: null })
  })

  it("N23 / N24 funding allocation sums to 100 percent and rejects invalid percentages", () => {
    expect(allocateFunnel("1000", { awareness: 50, consideration: 30, conversion: 20 }).allocated.map((item) => item.spend))
      .toEqual(["500", "300", "200"])
    expect(() => allocateFunnel("1000", { awareness: 60, conversion: 60 })).toThrow(/summere til 100/)
  })

  it("G23 accepts the form's allocation map and stores unknown primary role as unclassified", () => {
    expect(readClassification({ primary: "unknown" }, "c-1")).toMatchObject({ primary: null, confirmed: false })
    expect(readClassification({ primary: "awareness", weights: { awareness: 60, conversion: 40 } }, "c-1")).toMatchObject({
      confirmed: true, weights: [{ role: "awareness", percent: 60 }, { role: "conversion", percent: 40 }],
    })
    expect(() => readClassification({ primary: "awareness", weights: { awareness: 60, conversion: 60 } }, "c-1"))
      .toThrow(/summere til 100/)
  })

  it("G23 reconciles account totals and only applies a confirmed classification", () => {
    const rows = [media(), media({ spend: "600", campaignId: "one" }), media({ spend: "200", campaignId: "two" })]
    const result = summarizeFunnel(rows, [
      { campaignId: "one", confirmed: true, primary: "awareness", secondary: ["consideration"] },
      { campaignId: "two", confirmed: false, primary: "conversion" },
    ])
    expect(result.groups[0].total).toBe("1000")
    expect(result.groups[0].stages.map((entry) => [entry.role, entry.spend])).toEqual([
      ["awareness", "600"], ["consideration", "0"], ["conversion", "0"], ["retention", "0"], ["unknown", "400"],
    ])
    expect(proposeClassification("Dagsbillet Nytår", [{
      id: "tickets", match: "starts_with", pattern: "Dagsbillet", priority: 1, version: 2, evidence: "Produktnavn", primary: "conversion",
    }], "2027-01-01")).toMatchObject({ origin: "rule", confirmed: false, evidence: "Produktnavn", ruleVersion: 2 })
  })

  it("deduplicates exact signals, exposes threshold evidence and honours opt-outs", () => {
    const plan = { id: "budget", title: "Budget januar", budget: "100000", projectedTotal: "120000",
      from: "2027-01-01", to: "2027-01-31", scope: { channel: "search", product: "day_ticket" } }
    const result = generateSignals({ ...metadata, budgets: [plan, { ...plan, scope: { product: "day_ticket", channel: "search" } }] })
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ ruleVersion: 1, evidence: { absoluteDeviation: "20000", relativeDeviation: "0.2" } })
    expect(generateSignals({ ...metadata, budgets: [plan] }, { absoluteBudgetOverrun: "20000" })).toHaveLength(0)
    expect(generateSignals({ ...metadata, budgets: [plan] }, { rules: { budget_overrun: { active: false } } })).toHaveLength(0)
  })

  it("snooze keeps status separate, and manual priority must have a reason", () => {
    const result = priorityScore({ urgency: 3, impact: null, evidence: 2, effort: 1, manual: { score: 20, reason: "Beslutningsmøde" } })
    expect(result).toMatchObject({ score: 20, automaticScore: 12, unknownImpact: true, manualReason: "Beslutningsmøde" })
    expect(visibleActions([{ state: "closed", score: 100 }, { state: "decided", snoozedUntil: "2027-02-12T10:00:00Z", score: 30 },
      { state: "planned", score: 5 }], metadata.asOf)).toEqual([{ state: "planned", score: 5 }])
    expect(followUpDates("2027-03-19T10:00:00Z")).toEqual([
      { date: "2027-04-02", daysAfterDecision: 14 }, { date: "2027-04-18", daysAfterDecision: 30 },
    ])
  })
})

describe("Publiceringsfrister", () => {
  it("D01–D09 use shared calendar arithmetic over the year boundary", () => {
    const result = seoDeadlines({ campaignStart: "2027-02-01", channels: ["ads", "organic", "combined", "llm"], asOf: "2026-11-20" })
    const [ads, organic, combined, llm] = result.channels
    expect(ads).toMatchObject({ minimum: "2027-01-29", recommendedStart: "2027-01-18", recommendedEnd: "2027-01-25", target: "2027-01-18" })
    expect(organic).toMatchObject({ minimum: "2027-01-18", recommendedStart: "2026-12-21", recommendedEnd: "2027-01-04", target: "2026-12-21" })
    expect(combined).toMatchObject({ minimum: null, recommendedStart: "2026-12-07", recommendedEnd: "2026-12-21", target: "2026-12-07" })
    expect(llm).toMatchObject({ minimum: null, recommendedStart: null, recommendedEnd: null, noMinimumRule: true })
    expect(result).toMatchObject({ target: "2026-12-07", minimum: "2027-01-18", missingMinimumChannels: ["combined", "llm"] })
  })

  it("shows chosen versus latest recommendation and observes both date boundaries", () => {
    const options = { campaignStart: "2027-02-01", channels: ["ads" as const], asOf: "2027-01-01", chosenLeadDays: { ads: 10 } }
    expect(seoDeadlines({ ...options, plannedDate: "2027-01-22" }).plannedStatus).toBe("buffer_met")
    expect(seoDeadlines({ ...options, plannedDate: "2027-01-25" }).plannedStatus).toBe("recommended_window")
    expect(seoDeadlines({ ...options, plannedDate: "2027-01-29" }).plannedStatus).toBe("minimum_only")
    expect(seoDeadlines({ ...options, plannedDate: "2027-01-30" }).plannedStatus).toBe("too_late")
  })

  it("keeps plan, confirmation and campaign start separate", () => {
    const options = { campaignStart: "2027-02-01", channels: ["llm", "ads"] as const, asOf: "2027-02-01", plannedDate: "2027-01-01", publishedDate: "2027-01-01" }
    expect(seoDeadlines({ ...options, channels: [...options.channels], verified: false })).toMatchObject({
      status: "critical", plannedStatus: "buffer_met", actualStatus: "critical", verifiedPublicationDate: null,
    })
    expect(seoDeadlines({ ...options, channels: [...options.channels], verified: true }).actualStatus).toBe("buffer_met")
  })

  it("preserves policy version and handles February 29", () => {
    const options = { campaignStart: "2028-03-03", channels: ["ads" as const], asOf: "2028-01-01" }
    expect(seoDeadlines(options).channels[0]).toMatchObject({ minimum: "2028-02-29", policyVersion: 1 })
    const edited = { ...publicationPolicies.ads, version: 2, minimum: [1, 2] as [number, number] }
    expect(seoDeadlines({ ...options, policies: { ads: edited } }).channels[0]).toMatchObject({ minimum: "2028-03-01", policyVersion: 2 })
  })
})

describe("Segmenter, kalendergrænser og kundemodning", () => {
  it.each([
    ["2027-03-29T10:00:00Z", "2027-01-28T23:00:00Z", "2027-01-28T22:59:59.999Z"],
    ["2027-11-01T11:00:00Z", "2027-09-02T22:00:00Z", "2027-09-02T21:59:59.999Z"],
  ])("includes local midnight and excludes the evaluation instant across DST (%s)", (asOf, included, before) => {
    expect(audienceDateWindow(asOf, 60)).toMatchObject({ start: included, end: asOf, timezone: "Europe/Copenhagen" })
    const result = evaluateAudience(recentDayTicketRule, [
      profile("first", included), profile("before", before), profile("cutoff", asOf),
    ], asOf)
    expect(result.members.map((member) => member.id)).toEqual(["first"])
    expect(result).toMatchObject({ count: 1, excluded: 2, unknown: 0, activatable: 0, consentUnknown: 1 })
  })

  it("preserves unknown under NOT, respects short-circuit truth and separates consent", () => {
    const rows = [profile("a", "2027-02-05T12:00:00Z"), { id: "missing" }]
    const unknown = evaluateAudience({ op: "not", rule: recentDayTicketRule }, rows, metadata.asOf)
    expect(unknown).toMatchObject({ count: 0, unknown: 1, excluded: 1 })
    const verified = evaluateAudience({
      op: "or", rules: [recentDayTicketRule, { op: "condition", field: "marketingConsent", operator: "is_true" }],
    }, [{ ...rows[0], consents: [
      { channel: "email", purpose: "marketing", status: "granted", at: "2027-02-01T10:00:00Z" },
      { channel: "email", purpose: "marketing", status: "withdrawn", at: "2027-02-09T10:00:00Z" },
    ] }], metadata.asOf)
    expect(verified).toMatchObject({ count: 1, eligible: 0, unknown: 0, reasons: { "activation:withheld_consent": 1 } })
  })

  it("G21 distinguishes valid card, gift card, day ticket and refund of the relevant line", () => {
    const base = profile("partial", "2027-02-05T12:00:00Z")
    const partial: Profile = { ...base,
      orders: [{ ...base.orders![0], status: "partial_refund", refunds: [{ amount: "200" }],
        lines: [{ product: "day_ticket", quantity: 1, refundedQuantity: 1 }, { product: "gift_card", quantity: 1 }] }],
      memberships: [{ product: "membership", status: "active", validFrom: "2027-02-01", validTo: "2028-02-01" }],
    }
    const active = { ...partial, id: "active", orders: [
      { ...partial.orders![0], id: "kept", lines: [{ product: "day_ticket", quantity: 2, refundedQuantity: 1 }] },
    ] }
    const unknown = { ...active, id: "unknown", orders: [
      { ...active.orders[0], id: "missing", lines: [{ product: "day_ticket", quantity: 1 }] },
    ] }
    const rows = [partial, active, unknown, profile("gift", "2027-02-05T15:00:00Z", "gift_card")]
    const result = evaluateAudience(recentDayTicketRule, rows, metadata.asOf)
    expect(result.members.map(({ id }) => id)).toEqual(["active"])
    expect(result).toMatchObject({ count: 1, excluded: 2, unknown: 1 })
    const card = evaluateAudience({ op: "condition", field: "validMembership", operator: "is_true" }, rows, metadata.asOf)
    expect(card.count).toBe(3)
  })

  it("N13 / N14 only reports union from trusted overlap", () => {
    expect(audienceOverlap(1000, 800, 300)).toMatchObject({ union: 1500 })
    expect(audienceOverlap(1000, 800)).toMatchObject({ union: null, reason: "overlap_unknown" })
    expect(overlapById(["one", "two"], ["two", "three"], true)).toMatchObject({ intersection: 1, union: 3 })
    expect(overlapById(["one", "two"], ["two", "three"], false).union).toBeNull()
    expect(audienceExportPreview({ destination: "meta", size: 10, activatable: 2 })).toMatchObject({
      status: "blocked", activatable: 2, matchCount: null, reached: null,
    })
  })

  it("G22 30/90/365-day customer value excludes customers censored at each common horizon", () => {
    const old = profile("old", "2026-02-01T12:00:00Z")
    const recent = profile("recent", "2026-12-01T12:00:00Z")
    old.orders!.push({ ...old.orders![0], id: "second", at: "2026-03-28T12:00:00Z", amount: "250" })
    const result = cohortValue([old, recent], metadata.asOf).results
    expect(result.find((row) => row.cohort === "2026-02" && row.days === 30)).toMatchObject({
      mature: 1, netRevenue: "500", repeatOrders: 0, comparable: true,
    })
    expect(result.find((row) => row.cohort === "2026-02" && row.days === 365)).toMatchObject({ mature: 1, netRevenue: "750", repeatOrders: 1 })
    expect(result.find((row) => row.cohort === "2026-12" && row.days === 90)).toMatchObject({ mature: 0, censored: 1, netRevenue: null, comparable: false })
  })
})

describe("Formler og personlige felter", () => {
  it("G10 parses allowed functions, evaluates units and uses aggregated ratio components", () => {
    const outcome = calculateFormula("1000 * safe_divide(sum(spend), sum(impressions))", {
      spend: [{ value: "9000", unit: "DKK" }, { value: "6000", unit: "DKK" }],
      impressions: [{ value: 10000, unit: "impressions" }, { value: 20000, unit: "impressions" }],
    })
    expect(outcome).toMatchObject({ value: "500", unit: "DKK/impressions", formulaVersion: 1 })
    const missing = calculateFormula("coalesce(cost,0)", { cost: { value: null, unit: "DKK" } })
    expect(missing).toMatchObject({ value: "0", unit: "DKK" })
    expect(calculateFormula("gennemsnit(2,4,6)+min(9,8)-max(1,3)", {}).value).toBe("9")
  })

  it("G10 refuses code, wrong unit, unknown fields and zero division after aggregation", () => {
    const fields = { dkk: { value: "100", unit: "DKK" }, usd: { value: "20", unit: "USD" }, percentage: { value: "18", unit: "%" } }
    expect(() => calculateFormula("dkk + usd", fields)).toThrow(/enheder/)
    expect(() => calculateFormula("percentage + dkk", fields)).toThrow(/enheder/)
    expect(() => calculateFormula("process.exit(0)", fields)).toThrow(/ugyldigt tegn/)
    expect(() => calculateFormula("alert(1)", fields)).toThrow(/ikke tilladt/)
    expect(() => calculateFormula("constructor", fields)).toThrow(/ikke tilgængeligt/)
    expect(calculateFormula("safe_divide(dkk,0)", fields)).toMatchObject({ value: null, reason: "zero_denominator" })
    expect(calculateFormula("dkk / (2 - 2)", fields)).toMatchObject({ value: null, reason: "zero_denominator" })
  })

  it("keeps incomplete sum empty unless a fallback is explicit", () => {
    expect(calculateFormula("sum(dkk)", { dkk: [{ value: "10", unit: "DKK" }, { value: null, unit: "DKK" }] }))
      .toMatchObject({ value: null, reason: "missing_value" })
    expect(() => calculateFormula("sum(dkk)+1", { dkk: [{ value: "10", unit: "DKK" }] })).toThrow(/enheder/)
  })

  it("G09 validates typed values, stable ids, dependencies and conversion errors without losing prior data", () => {
    const old = customFieldSchema.parse({ id: "cf01", name: "Ugepris", type: "text", entity: "actions" })
    const renamed = { ...old, name: "Pris" }
    expect(validateCustomValues([renamed], { cf01: "beløb vedhæftet" })).toEqual({
      valid: true, values: { cf01: "beløb vedhæftet" }, errors: {},
    })
    const next = { ...renamed, type: "decimal" as const }
    expect(previewFieldMigration(old, next, [{ id: "one", value: "123,50" }, { id: "two", value: "ukendt" }]))
      .toMatchObject({ valid: false, failures: 1, rows: [
        { id: "one", before: "123,50", after: "123.5", error: null }, { id: "two", before: "ukendt", after: null },
      ] })
    expect(customFieldDependencies(old.id, [{ id: "rule", name: "Prisregel", active: true, fields: [old.id] }]))
      .toEqual([{ id: "rule", name: "Prisregel", active: true }])
    const frozen = validateCustomValues([{ ...old, archivedAt: metadata.asOf }], { cf01: "nyt" }, { existing: { cf01: "tidligere" } })
    expect(frozen).toMatchObject({ valid: false, values: { cf01: "tidligere" } })
  })

  it("keeps saved views within private local routes and validates comparison dates", () => {
    expect(savedViewSchema.safeParse({ name: "Fast udsnit", route: "/budget", filters: { from: "2027-01-02", to: "2027-02-01" } }).success).toBe(true)
    expect(savedViewSchema.safeParse({ name: "Fast udsnit", route: "https://elsewhere.invalid", filters: {} }).success).toBe(false)
    expect(savedViewSchema.safeParse({ name: "Fast udsnit", route: "/budget", filters: { comparison: "manual", comparisonFrom: "2027-02-01" } }).success).toBe(false)
  })
})
