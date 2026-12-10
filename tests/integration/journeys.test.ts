import { describe, expect, it } from "vitest"
import { publishSnapshot, readEvents } from "../../src/db/facts"
import { create, get, list, patch } from "../../src/db/store"
import { DEMO_JOURNEY_AS_OF, demoJourneyEvents, startJourneys } from "../../src/domain/journeys"
import { downloadReport, generateReport } from "../../src/server/reporting"
import { deliverDueJourneys, dueJourneySubjects, journeyOperation, runKlaviyoSync, runKlaviyoVerification } from "../../src/server/journey-service"

const practical = startJourneys[0]
const upgrade = startJourneys[3]

describe("G31–G38 journeys med PostgreSQL og isoleret Klaviyo-fixture", () => {
  it("gemmer den præcise driftsdiff og afstemmer en kladde, selv efter genlæsning", async () => {
    const journey = await create("journey", {
      name: practical.graph.name, graph: practical.graph, asOf: DEMO_JOURNEY_AS_OF, events: demoJourneyEvents,
    })
    const simulated = await journeyOperation("simulate", journey, {}, "test")
    expect(simulated).toMatchObject({ valid: true, summary: { eligible: 1 } })
    const initial = await journeyOperation("prepare-approval", journey, { action: "deploy-draft" }, "test")
    expect(initial).toMatchObject({ requiresConfirmation: true, fixture: true })
    const { digest } = initial as { digest: string }
    const confirmed = await journeyOperation("prepare-approval", journey, { action: "deploy-draft", digest, confirm: true }, "test")
    expect(confirmed).toHaveProperty("approvalId")
    const result = await journeyOperation("deploy-draft", journey, { fixtureFault: "timeout_after_create" }, "test")
    expect(result).toMatchObject({ state: "external_result_unknown", fixture: true })
    const reloaded = await get("journey", journey.id)
    expect(reloaded).not.toBeNull()
    const reconciled = await journeyOperation("reconcile", reloaded!, { action: "deploy-draft" }, "test")
    expect(reconciled).toMatchObject({ providerId: "fixture-flow-1", providerStatus: "draft", state: "reconciled" })
    const journal = await list("journey_journal", { filters: { journeyId: journey.id } })
    expect(journal).toHaveLength(1)
    expect(journal[0].data.state).toBe("reconciled")
    expect(await journeyOperation("compile", reloaded!, {}, "test")).toHaveProperty("release.providerId", "fixture-flow-1")
    const report = await generateReport({
      template: "journey", objectId: journey.id, scope: { from: "2027-04-10", to: "2027-04-10" },
    }, "test")
    const content = JSON.stringify(report.data.contents)
    expect(content).toContain("Simulationer med frosset tid")
    expect(content).toContain("Praktisk information før besøget")
    expect(content).not.toContain("demo-1")
    expect(content).not.toContain("fixture@example.invalid")
    const downloaded = await downloadReport(report.id, "md")
    expect(String(downloaded.body)).toContain("Simulationer med frosset tid")
  })

  it("tillader kun én aktiv version pr. meddelelsestrin og bevarer historisk pause", async () => {
    const journey = await create("journey", { name: upgrade.graph.name, graph: upgrade.graph })
    const drafts = await Promise.all([
      journeyOperation("deploy-draft", journey, {}, "test"),
      journeyOperation("deploy-draft", journey, {}, "test"),
    ])
    expect(drafts.some((item) => (item as { providerId?: string }).providerId === "fixture-flow-1")).toBe(true)
    expect(await journeyOperation("activate", journey, {}, "test")).toMatchObject({
      state: "verified", providerStatus: "live", fixture: true,
    })
    const edited = await patch("journey", journey.id, 1, { graph: { ...upgrade.graph, name: "Opgradering efter ny godkendelse" } })
    await journeyOperation("deploy-draft", edited, {}, "test")
    await expect(journeyOperation("activate", edited, {}, "test")).rejects.toMatchObject({ code: "external_conflict" })
    expect(await journeyOperation("pause", edited, { version: 1 }, "test")).toMatchObject({
      providerStatus: "manual", fixture: true,
    })
    expect(await journeyOperation("activate", edited, {}, "test")).toMatchObject({
      providerStatus: "live", fixture: true,
    })
    const versions = await list("journey_release", { filters: { journeyId: journey.id } })
    expect(versions.map((row) => row.data.status).sort()).toEqual(["live", "manual"])
    expect((await deliverDueJourneys("test")).state).toBe("external_actions_disabled")
  })

  it("publicerer fixtureevents én gang og viser kildeverifikation uden liveflag", async () => {
    const connection = await create("connection", { name: "Klaviyo-fixture", provider: "klaviyo", config: {} })
    const verified = await runKlaviyoVerification(connection, "test")
    expect(verified).toMatchObject({ liveVerified: false, source: "fixture" })
    const row = verified.connection
    const period = { from: "2027-03-12", to: "2027-03-25" }
    const first = await runKlaviyoSync(row, period, "test")
    const second = await runKlaviyoSync(row, period, "test")
    expect(first).toMatchObject({ fixture: true, coverage: "complete", source: "fixture" })
    expect(first.snapshotId).toBe(second.snapshotId)
    const stored = await readEvents({ source: "demonstration", subjectKey: "demo-1" })
    expect(stored.filter((item) => item.eventId === "demo-paid-1")).toHaveLength(1)
    const saved = await get("connection", row.id)
    expect(saved?.data.liveVerified).toBe(false)
  })
  it("finder nye, forfaldne og ændrede gæstetrin og springer afsluttede over", async () => {
    const sourceEventId = `slot-${crypto.randomUUID()}`
    const subjectKey = `candidate-${crypto.randomUUID()}`
    const releaseId = crypto.randomUUID()
    const paid = "2027-06-10T09:00:00Z"
    await publishSnapshot("journey-candidate", { start: "2027-06-10", end: "2027-06-10" }, {
      events: [{
        source: "journey-candidate", sourceEventId, eventId: sourceEventId, type: "order_paid",
        occurredAt: paid, receivedAt: paid, subjectKey, orderKey: "synthetic",
      }],
    })
    const query = (asOf: string) => dueJourneySubjects(releaseId, "order_paid", paid, asOf)
    expect((await query("2027-06-10T10:00:00Z")).map((item) => item.subjectKey)).toContain(subjectKey)
    const saved = await create("journey_run", {
      releaseId, triggerEventId: sourceEventId, state: "waiting", evaluatedAt: paid, nextCheckAt: "2027-06-11T10:00:00Z",
    })
    expect((await query("2027-06-10T10:00:00Z")).map((item) => item.subjectKey)).not.toContain(subjectKey)
    expect((await query("2027-06-11T10:00:00Z")).map((item) => item.subjectKey)).toContain(subjectKey)
    await patch("journey_run", saved.id, saved.version, { state: "completed", nextCheckAt: null })
    await publishSnapshot("journey-candidate", { start: "2027-06-10", end: "2027-06-10" }, {
      events: [{
        source: "journey-candidate", sourceEventId: sourceEventId + "-refund", type: "order_refunded",
        occurredAt: "2027-06-10T10:00:00Z", receivedAt: "2027-06-10T10:05:00Z", subjectKey, orderKey: "synthetic",
      }],
    })
    expect((await query("2027-06-10T10:04:00Z")).map((item) => item.subjectKey)).not.toContain(subjectKey)
    expect((await query("2027-06-10T10:05:00Z")).map((item) => item.subjectKey)).toContain(subjectKey)
  })
})
