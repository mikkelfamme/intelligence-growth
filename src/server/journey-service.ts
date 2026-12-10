import { Temporal } from "@js-temporal/polyfill"
import { and, eq, isNull, ne, sql } from "drizzle-orm"
import { z } from "zod"
import { connection } from "../db/client"
import { readMode, type DataMode } from "../db/config"
import { publishSnapshot, readEvents, recordSourceFailure } from "../db/facts"
import { records } from "../db/schema"
import {
  createInTransaction, fingerprint, get, getInTransaction, history, list, patchInTransaction, type RecordData, type Transaction,
} from "../db/store"
import { DEMO_JOURNEY_AS_OF, demoJourneyEvents, guestEventSchema, simulateJourney, validateJourney } from "../domain/journeys"
import {
  compileJourney, createKlaviyoFake, definitionHash, KlaviyoError, klaviyoRuntime, KLAVIYO_REVISION, klaviyoEventMappingSchema,
  type CompiledJourney, type CompileJourneyOptions, type KlaviyoFlowBinding, type KlaviyoFlowOperation, type KlaviyoWriteContext,
} from "../integrations/klaviyo"
import { AppError, appAsOf, type Fields } from "./contracts"
import { localQuotaDates, numericSetting, reserveQuota } from "./quota"

const actions = z.enum(["deploy-draft", "activate", "pause", "create-template"])
type ExternalAction = z.infer<typeof actions>
export type JourneyOperation = "validate" | "simulate" | "compile" | "deploy-draft" | "activate" | "pause" | "reconcile" | "prepare-approval" | "create-template"
type FakeSnapshot = ReturnType<ReturnType<typeof createKlaviyoFake>["snapshot"]>
type Release = {
  journeyId: string
  journeyVersion: number
  nodeId: string
  status: string
  graph: unknown
  draft: CompiledJourney
  binding?: KlaviyoFlowBinding
  templateId?: string | null
  activatedAt?: string | null
}
type Journal = {
  action: string
  operationKey: string
  digest: string
  state: string
  claimedAt: string
  receipt?: KlaviyoFlowOperation
  fixtureSnapshot?: FakeSnapshot
  retryAt?: string
  journeyId?: string
  nodeId?: string
  journeyVersion?: number
}
type Approval = { action: ExternalAction; operationKey: string; digest: string; expiresAt: string; journeyId: string; version: number }
const approvalValidity = 15 * 60_000
const fixtureModes = new Set(["demo", "test"])

export async function reserveKlaviyoRequest() {
  const limit = numericSetting(process.env.KLAVIYO_REQUESTS_PER_MINUTE ?? process.env.EXTERNAL_RATE_LIMIT_PER_MINUTE, 30, 1, 1000)
  try {
    await reserveQuota([{ resource: "API klaviyo", window: localQuotaDates().minute, amount: 1, limit }])
  } catch {
    throw new KlaviyoError("rate_limited", "Det samlede minutloft for Klaviyo er nået.", 429, true, 60_000)
  }
}

function json<T extends Fields>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
function stableId(...values: string[]): string {
  const value = fingerprint(values)
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-5${value.slice(13, 16)}-8${value.slice(17, 20)}-${value.slice(20, 32)}`
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}
function errorResponse(error: unknown): never {
  if (error instanceof KlaviyoError) {
    throw new AppError(error.code, error.message, error.status, error.retryable, { retryAfterMs: error.retryAfterMs })
  }
  throw error
}

async function underLock<T>(mutex: string, action: (tx: Transaction) => Promise<T>): Promise<T> {
  const { db } = await connection()
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${mutex}, 0))`)
    return action(tx)
  })
}
async function claimJournal(
  journalId: string,
  fields: Pick<Journal, "operationKey" | "action" | "digest" | "journeyId" | "nodeId" | "journeyVersion">,
  reconcileOnly = false,
) {
  return underLock(`journey-journal:${journalId}`, async (tx) => {
    if (fields.action === "activate" && fields.journeyId && !reconcileOnly) {
      const lane = `journey-admission:${fields.journeyId}:${fields.nodeId}`
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lane}, 0))`)
      const [conflict] = await tx.select({ id: records.id }).from(records).where(and(
        eq(records.dataMode, readMode()), isNull(records.archivedAt), ne(records.id, journalId),
        sql`${records.data}->>'journeyId' = ${fields.journeyId}`,
        sql`${records.data}->>'nodeId' = ${fields.nodeId}`,
        sql`${records.data}->>'journeyVersion' != ${String(fields.journeyVersion)}`,
        sql`((${records.kind} = 'journey_journal' AND ${records.data}->>'action' = 'activate' AND
          ${records.data}->>'state' IN ('claimed','external_result_unknown','retry_wait'))
          OR (${records.kind} = 'journey_release' AND ${records.data}->>'status' = 'live'))`,
      )).limit(1)
      if (conflict) throw new AppError("external_conflict", "En anden version af trinnet er aktiv eller skal afstemmes.", 409)
    }
    const row = await getInTransaction<Journal>(tx, "journey_journal", journalId, { lock: true })
    const now = Date.now()
    const stamp = new Date(now).toISOString()
    if (row && row.data.digest !== fields.digest)
      throw new AppError("external_conflict", "Samme eksterne operation har tidligere været forberedt med en anden definition.", 409)
    if (!row) {
      if (reconcileOnly) throw new AppError("not_found", "Der er ingen tidligere operation at afstemme.", 404)
      return { row: await createInTransaction<Journal>(tx, "journey_journal", json({
        ...fields, state: "claimed", claimedAt: stamp,
      }), { id: journalId }), send: true }
    }
    if (!reconcileOnly && row.data.state === "retry_wait" && row.data.retryAt && Date.parse(row.data.retryAt) <= now)
      return { row: await patchInTransaction<Journal>(tx, "journey_journal", row.id, row.version, { state: "claimed", claimedAt: stamp }), send: true }
    if (row.data.state === "claimed" && now - Date.parse(row.data.claimedAt) > 60_000) {
      return { row: await patchInTransaction<Journal>(tx, "journey_journal", row.id, row.version, { state: "external_result_unknown" }), send: false }
    }
    return { row, send: false }
  })
}
async function finishJournal(
  row: RecordData<Journal>,
  changes: Fields,
  release?: { id: string; data: Release },
  fixture?: { id: string; value: FakeSnapshot },
) {
  return underLock(`journey-journal:${row.id}`, async (tx) => {
    const current = await getInTransaction<Journal>(tx, "journey_journal", row.id, { lock: true })
    if (!current) throw new AppError("external_result_unknown", "Den eksterne ændring skal afstemmes mod journalen.", 409)
    // Both the response and the runtime binding are committed before a subsequent operation can use either.
    const saved = await patchInTransaction<Journal>(tx, "journey_journal", current.id, current.version, json(changes))
    if (release) {
      const previous = await getInTransaction<Release>(tx, "journey_release", release.id, { lock: true })
      if (previous) await patchInTransaction(tx, "journey_release", previous.id, previous.version, json(release.data))
      else await createInTransaction(tx, "journey_release", json(release.data), { id: release.id })
    }
    if (fixture) {
      const previous = await getInTransaction(tx, "journey_fixture_remote", fixture.id, { lock: true })
      if (previous) await patchInTransaction(tx, "journey_fixture_remote", fixture.id, previous.version, { value: fixture.value })
      else await createInTransaction(tx, "journey_fixture_remote", { value: fixture.value }, { id: fixture.id })
    }
    return saved
  })
}

async function versioned(row: RecordData, version?: number) {
  if (version === undefined || version === row.version) return { data: row.data, version: row.version }
  const previous = (await history(row.kind, row.id)).find((entry) => entry.version === version)
  if (!previous) throw new AppError("not_found", "Den valgte rejseversion findes ikke.", 404)
  return previous
}

async function connectionOptions() {
  const [row] = await list("connection", { filters: { provider: "klaviyo" }, limit: 2 })
  const candidates = z.record(z.string(), z.unknown()).safeParse(row?.data.config)
  return candidates.success ? candidates.data : {}
}

function configuredDraft(options: Fields, graph: unknown, journeyId: string, version: number, mode: string, input: Fields, templateId?: string) {
  const fixture = fixtureModes.has(mode)
  return compileJourney(graph, {
    journeyId, version,
    nodeId: text(input.nodeId),
    metricId: fixture ? "fixture-metric" : text(options.metricId) ?? process.env.KLAVIYO_HANDOFF_METRIC_ID,
    metricName: fixture ? undefined : text(options.metricName) ?? process.env.KLAVIYO_HANDOFF_METRIC_NAME,
    templateId: fixture ? templateId ?? "fixture-template" : templateId ?? text(options.templateId) ?? process.env.KLAVIYO_JOURNEY_TEMPLATE_ID,
    senderEmail: fixture ? "fixture@example.invalid" : text(options.senderEmail) ?? process.env.KLAVIYO_JOURNEY_SENDER_EMAIL,
    senderName: fixture ? "Demonstration" : text(options.senderName) ?? process.env.KLAVIYO_JOURNEY_SENDER_NAME,
    serviceEligibilityProperty: fixture ? "growth_service_allowed" : text(options.serviceEligibilityProperty) ?? process.env.KLAVIYO_SERVICE_PROPERTY,
    transactionalApproved: fixture || (options.transactionalApproved === true && process.env.KLAVIYO_SERVICE_APPROVAL_VERIFIED === "true"),
  } satisfies CompileJourneyOptions)
}

function canonicalEvents(rows: Awaited<ReturnType<typeof readEvents>>) {
  return rows.map((row) => ({
    eventId: row.eventId, sourceEventId: row.sourceEventId, source: row.source, schemaVersion: 1 as const,
    type: row.type, occurredAt: row.occurredAt, receivedAt: row.receivedAt, subjectKey: row.subjectKey,
    orderKey: row.orderKey, ticketKey: row.ticketKey, properties: row.properties,
  }))
}

function approvalDetails(action: ExternalAction, draft: CompiledJourney, binding?: KlaviyoFlowBinding) {
  if (action === "deploy-draft") return { operationKey: draft.operationKey, digest: draft.digest, diff: draft.payload }
  if (action === "create-template") return {
    operationKey: `${draft.operationKey}:template`, digest: definitionHash(draft.templatePayload), diff: draft.templatePayload,
  }
  if (!binding) throw new AppError("not_ready", "Opret og afstem flowets kladde, før du ændrer status.", 409)
  const status = action === "activate" ? "live" : "manual"
  return {
    operationKey: `${draft.operationKey}:${action}`,
    digest: definitionHash([draft.digest, binding.providerId, binding.remoteHash, status]),
    diff: { data: { type: "flow", id: binding.providerId, attributes: { status } } },
  }
}

function approvalIdFor(value: Approval) {
  return stableId("journey-approval", value.action, value.operationKey, value.digest)
}

async function confirmedApproval(input: Fields, scope: Omit<Approval, "expiresAt">, mode: string): Promise<KlaviyoWriteContext> {
  if (fixtureModes.has(mode)) return { mode, liveExternalActions: false }
  if (mode !== "production" || process.env.LIVE_EXTERNAL_ACTIONS !== "true")
    throw new AppError("external_actions_disabled", "Eksterne handlinger afventer den separate driftsaktivering.", 403)
  const inputId = z.uuid().safeParse(input.approvalId)
  if (!inputId.success) throw new AppError("approval_required", "Gem driftsgodkendelse for den præcise ændring først.", 409)
  const approved = await get<Approval>("journey_approval", inputId.data)
  if (!approved || approved.archivedAt || Date.parse(approved.data.expiresAt) <= Date.now() ||
    Object.entries(scope).some(([key, value]) => approved.data[key as keyof Approval] !== value)) {
    throw new AppError("approval_required", "Godkendelsen er udløbet eller gælder en anden ændring.", 409)
  }
  return {
    mode, liveExternalActions: true,
    approval: { action: scope.action, digest: scope.digest, operationKey: scope.operationKey },
  }
}

function makeBinding(draft: CompiledJourney, receipt: KlaviyoFlowOperation): KlaviyoFlowBinding | undefined {
  if (!receipt.providerId || !receipt.definitionHash) return undefined
  return {
    journeyId: draft.journeyId, version: draft.version, nodeId: draft.nodeId,
    providerId: receipt.providerId, remoteHash: receipt.definitionHash,
  }
}

export async function journeyOperation(operation: JourneyOperation, row: RecordData, input: Fields, mode: string) {
  if (readMode() !== mode || row.dataMode !== mode) throw new AppError("missing_scope", "Rejsen ligger i et andet dataområde.", 403)
  if (row.archivedAt && !["validate", "simulate", "compile"].includes(operation))
    throw new AppError("record_archived", "Gendan kladden før ekstern behandling.", 409)
  const version = z.number().int().positive().optional().parse(input.version)
  const selection = await versioned(row, version)
  const graph = selection.data.graph
  if (operation === "validate") {
    const validation = validateJourney(graph)
    return {
      ...validation,
      platform: { revision: KLAVIYO_REVISION, hasLocalTiming: validation.graph?.timing === "app", controls: ["consent", "suppression"] },
    }
  }
  if (operation === "simulate") {
    const fixture = fixtureModes.has(mode)
    const asOf = z.iso.datetime({ offset: true }).optional().parse(input.asOf) ??
      (fixture ? text(selection.data.asOf) ?? DEMO_JOURNEY_AS_OF : new Date().toISOString())
    if (!fixture && input.events !== undefined) throw new AppError("missing_scope", "Produktion bruger kun autoriserede canonical hændelser.", 403)
    const limit = 10_001
    const guestEvents = fixture
      ? input.events ?? selection.data.events ?? demoJourneyEvents
      : canonicalEvents(await readEvents({
        end: asOf, limit, subjectKey: text(input.subjectKey), start: z.iso.datetime({ offset: true }).optional().parse(input.from),
      }))
    if (Array.isArray(guestEvents) && guestEvents.length === limit)
      throw new AppError("data_not_ready", "Vælg en kortere periode eller en pseudonym profil til simuleringen.", 422)
    const evaluated = simulateJourney(graph, guestEvents, { asOf, journeyId: row.id, version: selection.version })
    if (!evaluated.valid) return evaluated
    const inputChecksum = fingerprint(guestEvents)
    const simulationId = stableId("journey-simulation", row.id, String(selection.version), evaluated.asOf, inputChecksum)
    await underLock(`journey-simulation:${simulationId}`, async (tx) => {
      const existing = await getInTransaction(tx, "journey_simulation", simulationId)
      if (existing) return existing
      return createInTransaction(tx, "journey_simulation", {
        journeyId: row.id, journeyVersion: selection.version, asOf: evaluated.asOf,
        source: fixture ? "fixture" : "canonical_events", summary: evaluated.summary, inputChecksum,
      }, { id: simulationId })
    })
    return { ...evaluated, simulationId }
  }
  const options = await connectionOptions()
  const preview = configuredDraft(options, graph, row.id, selection.version, mode, input)
  if (!preview.ok) {
    if (operation === "compile") return preview
    throw new AppError("invalid_journey", preview.issues.join(" "), 422)
  }
  const releaseId = stableId("journey-release", preview.journeyId, String(preview.version), preview.nodeId)
  const release = await get<Release>("journey_release", releaseId)
  const action = operation === "reconcile" || operation === "prepare-approval"
    ? actions.parse(input.action ?? "deploy-draft") : operation === "compile" ? "deploy-draft" : operation
  if (action === "create-template" && release?.data.binding)
    throw new AppError("external_conflict", "Opret en ny rejseversion, før du ændrer skabelonen for et tilknyttet flow.", 409)
  const draft = release?.data.binding ? release.data.draft
    : release?.data.templateId ? configuredDraft(options, graph, row.id, selection.version, mode, input, release.data.templateId)
    : preview
  if (!draft.ok) return draft
  if (operation === "compile") return { ...draft, release: release ? {
    status: release.data.status, providerId: release.data.binding?.providerId, templateId: release.data.templateId,
  } : null }
  const details = approvalDetails(action, draft, release?.data.binding)
  const scope = { action, operationKey: details.operationKey, digest: details.digest, journeyId: row.id, version: selection.version }
  if (operation === "prepare-approval") {
    if (input.confirm !== true) return { ...details, requiresConfirmation: true, expiresAfterMinutes: 15, fixture: fixtureModes.has(mode) }
    if (input.digest !== details.digest) throw new AppError("external_conflict", "Ændringen blev opdateret. Gennemgå den igen.", 409)
    const approval: Approval = { ...scope, expiresAt: new Date(Date.now() + approvalValidity).toISOString() }
    const approvalId = approvalIdFor(approval)
    const saved = await underLock(`journey-approval:${approvalId}`, async (tx) => {
      const previous = await getInTransaction(tx, "journey_approval", approvalId, { lock: true })
      return previous ? patchInTransaction(tx, "journey_approval", approvalId, previous.version, approval)
        : createInTransaction(tx, "journey_approval", approval, { id: approvalId })
    })
    return { ...details, approvalId: saved.id, expiresAt: approval.expiresAt, fixture: fixtureModes.has(mode) }
  }
  const journalId = stableId("journey-journal", details.operationKey, action === "deploy-draft" ? "draft" : details.digest)
  const artifactId = stableId("journey-fixture", draft.journeyId, String(draft.version), draft.nodeId)
  const fixtureRecord = fixtureModes.has(mode) ? await get<{ value: FakeSnapshot }>("journey_fixture_remote", artifactId) : null
  const previous = await get<Journal>("journey_journal", journalId)
  const fake = fixtureModes.has(mode) ? createKlaviyoFake({
    snapshot: fixtureRecord?.data.value ?? previous?.data.fixtureSnapshot,
    failAfterCreate: input.fixtureFault === "timeout_after_create" && !previous,
  }) : undefined
  const client = fake?.client ?? klaviyoRuntime({ reserveRequest: reserveKlaviyoRequest })
  const context = operation === "reconcile"
    ? { mode, liveExternalActions: false }
    : await confirmedApproval(input, scope, mode)
  if (action === "activate") {
    const currentlyLive = await list<Release>("journey_release", { filters: { journeyId: row.id, nodeId: draft.nodeId, status: "live" } })
    if (currentlyLive.some((item) => item.id !== releaseId))
      throw new AppError("external_conflict", "Sæt den aktive version af trinnet på pause først.", 409)
  }
  const claim = await claimJournal(journalId, {
    action, operationKey: details.operationKey, digest: details.digest,
    journeyId: row.id, nodeId: draft.nodeId, journeyVersion: selection.version,
  }, operation === "reconcile")
  if (claim.row.data.state === "claimed" && !claim.send) return { ...details, state: "in_progress", fixture: fixtureModes.has(mode) }
  if (claim.row.data.state === "retry_wait" && !claim.send) return { ...details, state: "retry_wait", retryAt: claim.row.data.retryAt, fixture: fixtureModes.has(mode) }
  if (claim.row.data.state === "failed" && !claim.send) return { ...details, state: "failed", fixture: fixtureModes.has(mode) }

  try {
    if (action === "create-template") {
      if (!claim.send && release?.data.templateId) return { state: "reconciled", providerId: release.data.templateId, fixture: client.fixture }
      const output = claim.send ? await client.createTemplate(draft, context) : await client.reconcileTemplate(draft)
      await finishJournal(claim.row, { state: output.state, providerId: output.id, fixtureSnapshot: fake?.snapshot() }, output.id ? {
        id: releaseId,
        data: {
          journeyId: row.id, journeyVersion: selection.version, nodeId: draft.nodeId, status: "draft",
          graph, draft, templateId: output.id,
        },
      } : undefined, fake ? { id: artifactId, value: fake.snapshot() } : undefined)
      return { state: output.state, providerId: output.id, fixture: client.fixture }
    }
    let receipt: KlaviyoFlowOperation
    if (!claim.send && claim.row.data.receipt && claim.row.data.receipt.state !== "external_result_unknown") {
      return claim.row.data.receipt
    }
    if (action === "deploy-draft") {
      receipt = claim.send ? await client.deployDraft(draft, context)
        : await client.reconcileFlow(draft, claim.row.data.receipt ?? {
          state: "external_result_unknown", operationKey: draft.operationKey, digest: draft.digest, name: draft.flowName, fixture: client.fixture,
        })
    } else {
      const binding = release!.data.binding!
      if (claim.send) {
        receipt = await client.changeFlowStatus(draft, binding, action, context)
      } else {
        receipt = await client.reconcileFlowStatus(draft, binding, action)
      }
    }
    const acceptedBinding = receipt.state === "external_result_unknown" ? undefined : makeBinding(draft, receipt)
    const data = acceptedBinding && receipt.providerStatus ? {
      journeyId: row.id, journeyVersion: selection.version, nodeId: draft.nodeId,
      graph, draft, binding: acceptedBinding, status: receipt.providerStatus,
      templateId: release?.data.templateId,
      activatedAt: receipt.providerStatus === "live" ? new Date().toISOString() : null,
    } : undefined
    await finishJournal(claim.row, { state: receipt.state, receipt, fixtureSnapshot: fake?.snapshot() },
      data ? { id: releaseId, data } : undefined, fake ? { id: artifactId, value: fake.snapshot() } : undefined)
    return receipt
  } catch (error) {
    if (error instanceof KlaviyoError) {
      const wait = error.code === "rate_limited"
      await finishJournal(claim.row, {
        state: !claim.send || error.code === "external_result_unknown" ? "external_result_unknown" : wait ? "retry_wait" : "failed",
        errorCode: error.code, retryAt: wait ? new Date(Date.now() + (error.retryAfterMs ?? 30_000)).toISOString() : undefined,
        fixtureSnapshot: fake?.snapshot(),
      })
    }
    errorResponse(error)
  }
}

export async function saveKlaviyoProfileBindings(profileBindings: { subjectKey: string; providerProfileId: string }[], transaction?: Transaction) {
  const valid = z.array(z.object({
    subjectKey: z.string().regex(/^[\w.-]+:[a-f0-9]{64}$/),
    providerProfileId: z.string().regex(/^[A-Za-z0-9._:-]{1,150}$/),
  })).max(10_000).parse(profileBindings)
  async function save(tx: Transaction) {
    for (const binding of valid) {
      const profileId = stableId("klaviyo-profile", binding.subjectKey)
      const row = await getInTransaction(tx, "klaviyo_profile", profileId, { lock: true })
      if (row && row.data.providerProfileId !== binding.providerProfileId)
        throw new AppError("external_conflict", "En pseudonym profil er knyttet til en anden Klaviyo-profil.", 409)
      if (!row) await createInTransaction(tx, "klaviyo_profile", binding, { id: profileId })
    }
  }
  if (transaction) return save(transaction)
  const { db } = await connection()
  return db.transaction(save)
}

export async function dueJourneySubjects(releaseId: string, triggerType: string, activeSince: string, asOf: string) {
  const { pool } = await connection()
  const { rows } = await pool.query<{ subject_key: string; event_ids: string[] }>(
    `select candidate.subject_key, array_agg(distinct candidate.event_id) as event_ids
      from growth_guest_event candidate
      left join growth_record run on run.kind='journey_run' and run.data_mode=$1 and run.archived_at is null
        and run.data->>'releaseId'=$2 and run.data->>'triggerEventId'=candidate.event_id
      where candidate.type=$3 and candidate.occurred_at >= $4::timestamptz
        and candidate.occurred_at <= $5::timestamptz and candidate.received_at <= $5::timestamptz
        and (
          run.id is null
          or (run.data->>'nextCheckAt')::timestamptz <= $5::timestamptz
          or exists (
            select 1 from growth_guest_event changed
            where changed.subject_key=candidate.subject_key and changed.occurred_at <= $5::timestamptz
              and changed.received_at <= $5::timestamptz
              and greatest(changed.occurred_at, changed.received_at) > (run.data->>'evaluatedAt')::timestamptz
          )
        )
      group by candidate.subject_key
      order by min(candidate.occurred_at), candidate.subject_key
      limit 100`,
    [readMode(), releaseId, triggerType, activeSince, asOf],
  )
  return rows.map((row) => ({ subjectKey: row.subject_key, eventIds: row.event_ids }))
}

async function saveRun(id: string, data: Fields) {
  return underLock(`journey-run:${id}`, async (tx) => {
    const existing = await getInTransaction(tx, "journey_run", id, { lock: true })
    if (!existing) return createInTransaction(tx, "journey_run", json(data), { id })
    if (fingerprint(existing.data) !== fingerprint(data) &&
      Date.parse(String(existing.data.evaluatedAt ?? 0)) <= Date.parse(String(data.evaluatedAt))) {
      return patchInTransaction(tx, "journey_run", existing.id, existing.version, json(data))
    }
    return existing
  })
}

export async function deliverDueJourneys(mode: string) {
  if (readMode() !== mode) throw new AppError("missing_scope", "Workerens dataområde matcher ikke rejsen.", 403)
  if (mode !== "production" || process.env.LIVE_EXTERNAL_ACTIONS !== "true")
    return { state: "external_actions_disabled", accepted: 0 }
  const releases = await list<Release>("journey_release", { filters: { status: "live" }, limit: 250 })
  const client = klaviyoRuntime({ reserveRequest: reserveKlaviyoRequest })
  const asOf = new Date().toISOString()
  const summary: Fields = { state: "checked", accepted: 0, blocked: 0, externalResultUnknown: 0, pending: 0 }
  const count = (key: string) => { summary[key] = Number(summary[key] ?? 0) + 1 }
  for (const release of releases) {
    const data = release.data
    const bound = data.binding
    if (!bound || !data.activatedAt) continue
    const current = await get("journey", data.journeyId)
    if (!current || current.archivedAt) continue
    const graph = validateJourney(data.graph)
    const trigger = graph.graph?.nodes.find((node) => node.type === "trigger")
    if (!trigger || !graph.valid) {
      count("blocked")
      continue
    }
    const candidates = await dueJourneySubjects(release.id, trigger.event, data.activatedAt, asOf)
    for (const { subjectKey, eventIds } of candidates) {
      const scope = { releaseId: release.id, journeyId: data.journeyId, journeyVersion: data.journeyVersion, subjectKey, evaluatedAt: asOf }
      const block = async (reason: string) => {
        count("blocked")
        summary.reason = reason
        for (const triggerEventId of eventIds) await saveRun(stableId("journey-run", release.id, triggerEventId), {
          ...scope, triggerEventId, state: "excluded", reason, nextCheckAt: null,
        })
      }
      const sourceRows = await readEvents({ end: asOf, subjectKey, limit: 10_001 })
      if (sourceRows.length > 10_000) {
        await block("En enkelt profils hændelsesgrundlag overskrider 10.000 rækker.")
        continue
      }
      const eligible = z.array(guestEventSchema).safeParse(canonicalEvents(sourceRows))
      if (!eligible.success) {
        await block("En canonical hændelse kan ikke bruges til kontrolleret udsendelse.")
        continue
      }
      const simulation = simulateJourney(graph.graph, eligible.data, {
        asOf, journeyId: data.journeyId, version: data.journeyVersion, activeSince: data.activatedAt, processing: "worker",
      })
      if (!simulation.valid) {
        await block("Forløbet kunne ikke evalueres sikkert.")
        continue
      }
      for (const omitted of simulation.excludedEvents) {
        await saveRun(stableId("journey-run", release.id, omitted.eventId), {
          ...scope, triggerEventId: omitted.eventId, state: "excluded", reason: omitted.reason, nextCheckAt: null,
        })
      }
      for (const run of simulation.runs) {
        const delivery: Array<{ key: string; state: string }> = []
        let nextCheckAt: string | null = run.steps.filter((step) => step.outcome === "waiting").map((step) => step.dueAt).filter((date): date is string => Boolean(date)).sort()[0] ?? null
        const recheck = (minutes: number) => {
          const due = new Date(Date.parse(asOf) + minutes * 60_000).toISOString()
          nextCheckAt = nextCheckAt === null || due < nextCheckAt ? due : nextCheckAt
        }
        if (run.state === "waiting") count("pending")
        for (const proposal of run.proposals.filter((item) => item.nodeId === data.nodeId)) {
          const profile = await get("klaviyo_profile", stableId("klaviyo-profile", proposal.subjectKey))
          const profileId = text(profile?.data.providerProfileId)
          if (!profileId) {
            count("blocked")
            recheck(15)
            continue
          }
          const key = stableId("journey-handoff", proposal.key)
          const claim = await claimJournal(key, {
            action: "handoff", operationKey: `klaviyo:event:${proposal.key}`,
            digest: fingerprint([data.draft.digest, proposal.key, profileId]),
          })
          try {
            if (claim.row.data.state === "provider_accepted" || claim.row.data.state === "failed") {
              delivery.push({ key: proposal.key, state: claim.row.data.state })
              continue
            }
            if (!claim.send && claim.row.data.state !== "external_result_unknown") {
              recheck(1)
              continue
            }
            const updated = await get<Release>("journey_release", release.id)
            if (!updated || updated.data.status !== "live" || updated.data.binding?.remoteHash !== bound.remoteHash) {
              if (claim.send) await finishJournal(claim.row, { state: "failed", errorCode: "binding_changed" })
              count("blocked")
              continue
            }
            const confirmLatest = async () => {
              const currentAt = new Date().toISOString()
              const latest = await readEvents({ end: currentAt, subjectKey: proposal.subjectKey, limit: 10_001 })
              const atSend = simulateJourney(data.graph, canonicalEvents(latest), {
                asOf: currentAt, journeyId: data.journeyId, version: data.journeyVersion,
                activeSince: data.activatedAt ?? undefined, processing: "worker",
              })
              const verified = atSend.runs.flatMap((item) => item.proposals).find((item) => item.key === proposal.key)
              const local = await get<Release>("journey_release", release.id)
              return Boolean(verified && fingerprint(verified.properties) === fingerprint(proposal.properties) &&
                local?.data.status === "live" && local.data.binding?.remoteHash === bound.remoteHash)
            }
            const handoff = claim.send ? await client.handoff(
              data.draft, bound, proposal, profileId, { mode, liveExternalActions: true }, undefined, confirmLatest,
            ) : await client.reconcileHandoff(data.draft, proposal.key, profileId)
            await finishJournal(claim.row, {
              state: handoff.state, proposalKey: handoff.key, journeyId: data.journeyId, nodeId: data.nodeId,
              journeyVersion: data.journeyVersion, triggerEventId: run.triggerEventId,
            })
            delivery.push({ key: proposal.key, state: handoff.state })
            count(handoff.state === "provider_accepted" ? "accepted" : "externalResultUnknown")
            if (handoff.state === "external_result_unknown") recheck(5)
          } catch (error) {
            if (!(error instanceof KlaviyoError)) throw error
            const wait = error.code === "rate_limited"
            const unknown = !claim.send || error.code === "external_result_unknown"
            const state = unknown ? "external_result_unknown" : wait ? "retry_wait" : "failed"
            await finishJournal(claim.row, {
              state, errorCode: error.code,
              retryAt: wait ? new Date(Date.now() + (error.retryAfterMs ?? 30_000)).toISOString() : undefined,
            })
            delivery.push({ key: proposal.key, state })
            if (wait || unknown) recheck(5)
            count("blocked")
          }
        }
        const localRunId = stableId("journey-run", release.id, run.triggerEventId)
        const previous = await get("journey_run", localRunId)
        const previousDeliveries = Array.isArray(previous?.data.delivery) ? previous.data.delivery as typeof delivery : []
        const deliveries = [...new Map([...previousDeliveries, ...delivery].map((item) => [item.key, item])).values()]
        await saveRun(localRunId, { ...scope, triggerEventId: run.triggerEventId, state: run.state, steps: run.steps, delivery: deliveries, nextCheckAt })
      }
    }
  }
  return summary
}

function klaviyoConnectionClient(row: RecordData, mode: DataMode, signal?: AbortSignal) {
  const parsed = z.record(z.string(), z.unknown()).safeParse(row.data.config ?? {})
  if (!parsed.success || row.dataMode !== mode || mode !== readMode() || row.data.provider !== "klaviyo" || row.archivedAt)
    throw new AppError("source_config_changed", "Klaviyo-forbindelsen er ikke tilgængelig i dette dataområde.", 409)
  const config = parsed.data
  const fixture = fixtureModes.has(mode)
  const client = fixture ? createKlaviyoFake().client : klaviyoRuntime({
    conversionMetricId: text(config.conversionMetricId) ?? process.env.KLAVIYO_CONVERSION_METRIC_ID,
    segmentId: text(config.segmentId) ?? process.env.KLAVIYO_TEST_SEGMENT_ID,
    profileId: text(config.profileId) ?? process.env.KLAVIYO_TEST_PROFILE_ID,
    signal, reserveRequest: reserveKlaviyoRequest,
  })
  return { fixture, config, client }
}

async function saveConnectionStatus(row: RecordData, data: Fields, actor: string, transaction?: Transaction) {
  async function save(tx: Transaction) {
    const latest = await getInTransaction(tx, "connection", row.id, { lock: true })
    if (!latest || latest.archivedAt || latest.data.provider !== "klaviyo" ||
      fingerprint(latest.data.config ?? {}) !== fingerprint(row.data.config ?? {}))
      throw new AppError("source_config_changed", "Klaviyo-konfigurationen blev ændret under kørslen.", 409)
    const changes = json(data)
    const newMark = text(changes.eventPollWatermark)
    const olderMark = text(latest.data.eventPollWatermark)
    if (newMark && olderMark && Date.parse(newMark) < Date.parse(olderMark)) delete changes.eventPollWatermark
    return patchInTransaction(tx, "connection", row.id, latest.version, changes, { actor })
  }
  if (transaction) return save(transaction)
  const { db } = await connection()
  return db.transaction(save)
}

function nextKlaviyoPoll(checkedAt: string, config: Fields) {
  if (config.activated !== true || config.paused === true) return null
  const minutes = 15
  return new Date(Math.floor(Date.parse(checkedAt) / (minutes * 60_000) + 1) * minutes * 60_000).toISOString()
}

export async function runKlaviyoVerification(row: RecordData, mode: DataMode, signal?: AbortSignal) {
  const { fixture, config, client } = klaviyoConnectionClient(row, mode, signal)
  const checkedAt = appAsOf(mode)
  const result = await client.verify()
  signal?.throwIfAborted()
  const capabilities = result.capabilities
  const metadata = capabilities.metadata.status
  const core = ["metadata", "events", "segments", "consent", "flowDefinition", "reporting"]
  const status = config.paused === true ? "paused"
    : metadata === "not_configured" ? "not_configured"
    : core.every((key) => capabilities[key].status === "verified") ? "healthy"
    : core.some((key) => capabilities[key].status === "verified") ? "partial"
    : metadata === "missing_permission" ? "missing_permission" : "error"
  const verified = core.filter((key) => capabilities[key].status === "verified")
  const missing = core.filter((key) => !verified.includes(key)).map((key) => capabilities[key].reason ?? key)
  const scopes = [...new Set(Object.values(capabilities).flatMap((value) => value.scopes))]
  const liveVerified = !fixture && verified.length > 0
  const source = fixture ? "fixture" : "provider"
  const fields = {
    status, liveVerified, source, scopes, capabilities, missing,
    lastAttempt: checkedAt, nextScheduledAt: nextKlaviyoPoll(checkedAt, config),
    lastVerifiedAt: liveVerified ? checkedAt : row.data.lastVerifiedAt ?? null,
    errorCode: metadata === "missing_permission" ? "missing_permission" : null,
    verificationMetadata: { revision: KLAVIYO_REVISION, testedReadCapabilities: verified, fixture },
  }
  const saved = await saveConnectionStatus(row, fields, "worker:connection_verify")
  return { ...fields, checkedAt, connection: saved }
}

export async function runKlaviyoSync(row: RecordData, range: { from: string; to: string; incremental?: boolean }, mode: DataMode, signal?: AbortSignal) {
  const inputRange = z.object({ from: z.iso.date(), to: z.iso.date(), incremental: z.boolean().optional() }).refine((value) => value.from <= value.to).parse(range)
  const { fixture, client, config } = klaviyoConnectionClient(row, mode, signal)
  if (config.paused === true) throw new AppError("source_paused", "Klaviyo-forbindelsen er sat på pause.", 409)
  const observedAt = appAsOf(mode)
  const start = Temporal.PlainDate.from(inputRange.from)
  const end = Temporal.PlainDate.from(inputRange.to)
  const zone = "Europe/Copenhagen"
  const dbRange = { start: inputRange.from, end: inputRange.to }
  const rangeStart = start.toZonedDateTime(zone).toInstant().epochMilliseconds
  const rangeEnd = end.add({ days: 1 }).toZonedDateTime(zone).toInstant().epochMilliseconds
  const incremental = inputRange.incremental === true && !fixture
  const limit = incremental ? Math.min(rangeEnd, Date.parse(observedAt)) : rangeEnd
  const prior = text(row.data.eventPollWatermark)
  const rewind = numericSetting(String(config.pollLookbackMinutes ?? ""), 120, 15, 1440) * 60_000
  const priorMs = prior ? Date.parse(prior) : NaN
  const from = incremental && Number.isFinite(priorMs) && priorMs <= limit
    ? Math.max(rangeStart, priorMs - rewind) : rangeStart
  if (limit <= from) throw new AppError("data_not_ready", "Der er ingen tilgængelig Klaviyo-periode at synkronisere endnu.", 422)
  const since = new Date(from).toISOString()
  const through = new Date(limit).toISOString()
  const db = (await connection()).db
  try {
    const eventMap = z.record(z.string(), klaviyoEventMappingSchema).parse(config.eventMap ?? {})
    const result = fixture ? {
      events: demoJourneyEvents.filter((item) => Date.parse(item.occurredAt) >= Date.parse(since) && Date.parse(item.occurredAt) < Date.parse(through)),
      profileBindings: [],
      watermark: through,
    } : await client.pollEvents({ since, through, eventMap, observedAt })
    const reports: Awaited<ReturnType<typeof client.report>>[] = []
    if (config.reportsEnabled === true && !incremental) {
      const providerZone = text(config.accountTimeZone)
      if (!providerZone) throw new AppError("data_not_ready", "Vælg den verificerede Klaviyo-kontotidszone for rapportering.", 422)
      const localTimeframe = {
        start: start.toZonedDateTime(providerZone).toInstant().toZonedDateTimeISO(providerZone).toString({ timeZoneName: "never" }),
        end: end.add({ days: 1 }).toZonedDateTime(providerZone).toInstant().toZonedDateTimeISO(providerZone).toString({ timeZoneName: "never" }),
      }
      for (const kind of ["flow", "campaign"] as const) reports.push(await client.report(kind, localTimeframe))
    }
    signal?.throwIfAborted()
    const snapshot = await db.transaction(async (tx) => {
      const saved = await publishSnapshot("klaviyo", dbRange, {
        events: result.events.map((item) => ({ ...item, schemaVersion: "1.0" })),
      }, {
        watermark: result.watermark,
        observedAt,
        coverage: "complete",
        fields: {
          source: fixture ? "fixture" : "provider", revision: KLAVIYO_REVISION,
          timezone: zone, eventBasis: "occurred_at", periodIsHalfOpen: true, eventWindow: { since, through, incremental }, reports: z.json().parse(reports),
        },
      }, tx)
      if (!fixture) await saveKlaviyoProfileBindings(result.profileBindings, tx)
      await saveConnectionStatus(row, {
        status: "partial",
        liveVerified: !fixture,
        lastAttempt: observedAt,
        lastSuccessAt: observedAt,
        lastSuccess: observedAt,
        coveredFrom: start.toString(),
        coveredTo: Temporal.Instant.fromEpochMilliseconds(limit - 1).toZonedDateTimeISO(zone).toPlainDate().toString(),
        lastCoverage: { ...inputRange, since, through, status: "complete" },
        nextScheduledAt: nextKlaviyoPoll(observedAt, config),
        watermark: result.watermark, snapshotId: saved.snapshotId,
        ...(incremental ? { eventPollWatermark: result.watermark } : {}),
        source: fixture ? "fixture" : "provider",
        ...(reports.length ? { reportsSnapshotId: saved.snapshotId } : {}),
      }, "worker:sync", tx)
      return saved
    })
    return { ...snapshot, fixture, reports: reports.length, source: fixture ? "fixture" : "provider" }
  } catch (error) {
    const code = error instanceof KlaviyoError || error instanceof AppError ? error.code : "schema_changed"
    if (!signal?.aborted && code !== "source_config_changed") {
      await recordSourceFailure("klaviyo", dbRange, code, observedAt)
      await saveConnectionStatus(row, {
        status: ["permission_denied", "invalid_credentials"].includes(code) ? "missing_permission" : code === "not_configured" ? "not_configured" : "error",
        lastAttempt: observedAt, errorCode: code, errorMessage: error instanceof KlaviyoError ? error.message : "Synkroniseringen blev ikke publiceret.",
      }, "worker:sync")
    }
    throw error
  }
}
