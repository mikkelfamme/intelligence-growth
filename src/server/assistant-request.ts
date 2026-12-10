import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { connection } from '../db/client';
import { readMode } from '../db/config';
import { fingerprint } from '../db/hash';
import { idempotency } from '../db/schema';
import { get } from '../db/store';
import { AppError, ibKey } from './contracts';

const pendingMs = 5 * 60 * 1000;
const claimSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('started'), startedAt: z.number().int() }),
  z.object({ state: z.literal('finished'), answerId: z.uuid().nullable() }),
  z.object({ state: z.literal('failed'), code: z.string(), status: z.number().int(), message: z.string() }),
  z.object({ state: z.literal('result_unknown') }),
]);
type Claim = z.infer<typeof claimSchema>;
type Receipt = { answerId: string | null; evidenceSnapshotId: string | null };

function unknownResult() {
  return new AppError('external_result_unknown', 'Resultatet af AI-kaldet er uafklaret. Udbyderen kan allerede have registreret forbrug. Kontrollér forbruget, før du sender en ny forespørgsel.', 409);
}

function answerUnavailable() {
  return new AppError('assistant_result_unavailable', 'Forespørgslen er allerede afsluttet. Svaret er ikke tilgængeligt i samtalehistorikken.', 409);
}

async function claim(identity: string, hash: string): Promise<Claim | { state: 'claimed' }> {
  const { db } = await connection();
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity}, 0))`);
    const [existing] = await tx.select().from(idempotency).where(eq(idempotency.key, identity));
    if (!existing) {
      await tx.insert(idempotency).values({ key: identity, fingerprint: hash, response: { state: 'started', startedAt: Date.now() } satisfies Claim });
      return { state: 'claimed' };
    }
    if (existing.fingerprint !== hash) throw new AppError('idempotency_conflict', 'Genforsøgsnøglen er allerede brugt til et andet AI-spørgsmål eller filter.', 409);
    const state = claimSchema.parse(existing.response);
    if (state.state === 'started' && state.startedAt + pendingMs <= Date.now()) {
      const terminal = { state: 'result_unknown' } as const;
      await tx.update(idempotency).set({ response: terminal }).where(eq(idempotency.key, identity));
      return terminal;
    }
    return state;
  });
}

async function finish(identity: string, state: Claim) {
  const { db } = await connection();
  await db.update(idempotency).set({ response: state }).where(eq(idempotency.key, identity));
}

async function replay<T extends Receipt>(previous: Claim): Promise<T> {
  if (previous.state === 'started') {
    throw Object.assign(new AppError('assistant_in_progress', 'AI-forespørgslen behandles stadig. Prøv igen med samme genforsøgsnøgle for at hente resultatet.', 409, true), { retryAfterMs: 2000 });
  }
  if (previous.state === 'result_unknown') throw unknownResult();
  if (previous.state === 'failed') throw new AppError(previous.code, previous.message, previous.status);
  if (!previous.answerId) throw answerUnavailable();
  const snapshot = await get('evidence', previous.answerId);
  const answer = snapshot?.data.answer;
  if (snapshot?.archivedAt || !answer || typeof answer !== 'object' || Array.isArray(answer)) throw answerUnavailable();
  return { ...answer, answerId: previous.answerId, evidenceSnapshotId: previous.answerId } as T;
}

const knownFailures = new Set(['cost_limit', 'setup_required', 'validation_error', 'invalid_evidence']);

export async function runAssistantRequest<T extends Receipt>(key: string | undefined, input: unknown, run: () => Promise<T>): Promise<T> {
  if (key === undefined) return run();
  const identity = `${readMode()}:assistant-request:${fingerprint(ibKey.parse(key))}`;
  const current = await claim(identity, fingerprint(input));
  if (current.state !== 'claimed') return replay<T>(current);
  try {
    const answer = await run();
    await finish(identity, { state: 'finished', answerId: answer.answerId });
    return answer;
  } catch (error) {
    if (error instanceof AppError && knownFailures.has(error.code)) {
      await finish(identity, { state: 'failed', code: error.code, status: error.status, message: error.message }).catch(() => undefined);
      throw error;
    }
    await finish(identity, { state: 'result_unknown' }).catch(() => undefined);
    throw unknownResult();
  }
}
