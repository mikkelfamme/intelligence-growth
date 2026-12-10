import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { closeDatabase, connection } from '../../src/db/client';
import { fingerprint } from '../../src/db/hash';
import { create, get, list, patch } from '../../src/db/store';
import type { ProviderResult } from '../../src/server/assistant';
import { queryAssistant } from '../../src/server/workspace-service';

const mocks = vi.hoisted(() => ({ provider: vi.fn<() => Promise<ProviderResult>>(), reserve: vi.fn<() => Promise<void>>() }));
vi.mock('../../src/server/assistant', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/server/assistant')>();
  const ask: typeof original.askAssistant = (question, evidence, settings, mode) => original.askAssistant(question, evidence, settings, mode, {
    provider: mocks.provider, reserve: mocks.reserve, env: { OPENAI_API_KEY: 'local-provider-fixture' },
  });
  return { ...original, askAssistant: ask };
});

const receivedText = 'Syntetisk kopisvar til driftstesten';
const modelReply = { text: JSON.stringify({ observations: [{ text: receivedText, evidenceIds: ['metric-spend'] }], explanations: [], actions: [], limitations: [] }), inputTokens: 10, outputTokens: 20 };
const question = { question: 'Hvad viser mit kontantforbrug?', from: '2026-11-10', to: '2026-11-24' };
const name = `intelligence_assistant_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
const maintenance = new URL(process.env.DATABASE_URL!);
const target = new URL(maintenance);
target.pathname = `/${name}`;
const admin = new pg.Pool({ connectionString: maintenance.href });
let settingId: string;

beforeAll(async () => {
  await admin.query(`create database "${name}"`);
  vi.stubEnv('DATABASE_URL', target.href);
  vi.stubEnv('APP_MODE', 'test');
  vi.stubEnv('OPENAI_API_KEY', 'local-provider-fixture');
  await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts']);
  settingId = (await create('setting', { name: 'AI-fixture', kind: 'ai', provider: 'openai', model: 'fixture-model', storeConversations: true })).id;
});

beforeEach(() => {
  mocks.provider.mockReset().mockResolvedValue(modelReply);
  mocks.reserve.mockReset().mockResolvedValue(undefined);
});

afterAll(async () => {
  await closeDatabase();
  vi.unstubAllEnvs();
  for (let attempt = 0; ; attempt++) {
    try { await admin.query(`drop database if exists "${name}"`); break; }
    catch (error) { if (attempt >= 4 || (error as { code?: string }).code !== '55006') throw error; }
    await delay(100);
  }
  await admin.end();
});

async function setStorage(enabled: boolean) {
  const row = (await get('setting', settingId))!;
  await patch('setting', row.id, row.version, { storeConversations: enabled });
}

async function receiptFor(key: string) {
  const { pool } = await connection();
  const rows = await pool.query<{ response: unknown; fingerprint: string }>('select response, fingerprint from growth_idempotency where key = $1', [`test:assistant-request:${fingerprint(key)}`]);
  return rows.rows[0];
}

test('a cancelled browser response replays the saved evidence after only one provider dispatch and reservation', async () => {
  const key = randomUUID();
  const gate = Promise.withResolvers<ProviderResult>();
  mocks.provider.mockImplementationOnce(() => gate.promise);
  const first = queryAssistant(question, 'production', key);
  try {
    await vi.waitFor(() => expect(mocks.provider).toHaveBeenCalledTimes(1), { timeout: 5000 });
    await expect(queryAssistant(question, 'production', key)).rejects.toMatchObject({ code: 'assistant_in_progress', status: 409, retryable: true });
    await expect(queryAssistant({ ...question, question: 'Hvad er nettoomsætningen?' }, 'production', key)).rejects.toMatchObject({ code: 'idempotency_conflict', status: 409 });
    expect(await receiptFor(key)).toMatchObject({ response: { state: 'started' } });
  } finally {
    gate.resolve(modelReply);
    await first;
  }
  const original = await first;
  expect(original).toMatchObject({ provider: 'openai', model: 'fixture-model', evidenceSnapshotId: original.answerId, answerId: expect.any(String) });
  expect(await queryAssistant(question, 'production', key)).toEqual(original);
  expect((await list('evidence')).map(item => item.id)).toEqual([original.answerId]);
  expect(mocks.provider).toHaveBeenCalledTimes(1);
  expect(mocks.reserve).toHaveBeenCalledTimes(1);
});

test('an unsaved response leaves a minimal receipt and never dispatches again on replay', async () => {
  await setStorage(false);
  const previous = (await list('evidence')).length;
  const key = randomUUID();
  const result = await queryAssistant(question, 'production', key);
  expect(result).toMatchObject({ provider: 'openai', answerId: null, evidenceSnapshotId: null, observations: [{ text: receivedText }] });
  expect((await list('evidence')).length).toBe(previous);
  const receipt = await receiptFor(key);
  expect(receipt).toMatchObject({ response: { state: 'finished', answerId: null }, fingerprint: expect.stringMatching(/^[\da-f]{64}$/) });
  expect(JSON.stringify(receipt)).not.toContain(receivedText);
  expect(JSON.stringify(receipt)).not.toContain(question.question);
  await expect(queryAssistant(question, 'production', key)).rejects.toMatchObject({ code: 'assistant_result_unavailable', status: 409, retryable: false });
  expect(mocks.provider).toHaveBeenCalledTimes(1);
  expect(mocks.reserve).toHaveBeenCalledTimes(1);
});

test('a provider timeout or abandoned claim remains unknown and prevents blind retry', async () => {
  const key = randomUUID();
  mocks.provider.mockRejectedValueOnce(Object.assign(new Error('Fixture timeout'), { name: 'TimeoutError' }));
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(queryAssistant(question, 'production', key)).rejects.toMatchObject({ code: 'external_result_unknown', status: 409, retryable: false });
  }
  expect((await receiptFor(key)).response).toEqual({ state: 'result_unknown' });
  expect(mocks.provider).toHaveBeenCalledTimes(1);
  expect(mocks.reserve).toHaveBeenCalledTimes(1);

  const abandoned = randomUUID();
  const { pool } = await connection();
  const requestedScope = { from: question.from, to: question.to };
  await pool.query('insert into growth_idempotency(key,fingerprint,response) values ($1,$2,$3)', [
    `test:assistant-request:${fingerprint(abandoned)}`, fingerprint({ question: question.question, scope: requestedScope }),
    JSON.stringify({ state: 'started', startedAt: Date.now() - 6 * 60 * 1000 }),
  ]);
  await expect(queryAssistant(question, 'production', abandoned)).rejects.toMatchObject({ code: 'external_result_unknown' });
  expect((await receiptFor(abandoned)).response).toEqual({ state: 'result_unknown' });
  expect(mocks.provider).toHaveBeenCalledTimes(1);
});

test('a configured provider requires a client key and the deterministic demo does not use the provider', async () => {
  await expect(queryAssistant(question, 'production')).rejects.toMatchObject({ code: 'idempotency_required', status: 400 });
  const demo = await queryAssistant(question, 'demo');
  expect(demo).toMatchObject({ provider: 'none', model: null, usage: null });
  expect(await queryAssistant(question, 'demo')).toEqual(demo);
  expect(mocks.provider).not.toHaveBeenCalled();
  expect(mocks.reserve).not.toHaveBeenCalled();
});
