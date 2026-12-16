import { Temporal } from "@js-temporal/polyfill";

// Planlægning for workerens once-tilstand (»kør forfaldne job og stop«).
// Ren funktion uden database, så den kan afprøves direkte.

export const defaultInitialSyncDays = 400;
export const maxInitialSyncDays = 1825;

export function asWhole(raw: unknown, fallback: number, min: number, max: number) {
  const result = Number(raw ?? fallback);
  return Number.isInteger(result) && result >= min && result <= max ? result : fallback;
}

function plainDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  try { return Temporal.PlainDate.from(value.slice(0, 10)); } catch { return null; }
}

export const defaultChunkDays = 31;

export type SyncedState = {
  /** Første og sidste dag i den sammenhængende periode, der er hentet uden fejl. */
  syncedFrom?: unknown;
  syncedTo?: unknown;
  /** Den dag (Europe/Copenhagen), hvor perioden sidst blev hentet helt frem til i går. */
  refreshedOn?: unknown;
};

export type OnceRangeInput = {
  /** Dagens dato i Europe/Copenhagen. */
  today: string;
  /** 1 = mandag … 7 = søndag. */
  weekday: number;
  /** Hændelseskilder (Klaviyo) hentes trinvist op til i dag, én gang pr. kørsel. */
  events: boolean;
  synced: SyncedState;
  /** Kildens egen tilbageblik i dage. */
  lookbackDays?: unknown;
  /** Hvor langt tilbage den første fulde synkronisering henter. */
  initialDays: number;
  /** Højst så mange dage pr. job, så kildernes loft for API-kald ikke rammes. */
  chunkDays?: number;
};
type Range = { from: string; to: string; incremental?: true };

const later = (a: Temporal.PlainDate, b: Temporal.PlainDate) => Temporal.PlainDate.compare(a, b) > 0 ? a : b;
const earlier = (a: Temporal.PlainDate, b: Temporal.PlainDate) => Temporal.PlainDate.compare(a, b) < 0 ? a : b;
const range = (from: Temporal.PlainDate, to: Temporal.PlainDate): Range => ({ from: from.toString(), to: to.toString() });

/**
 * Næste periode, en once-kørsel skal hente for en kilde, eller null når intet mangler.
 * Rækkefølge: først de nyeste dage (hul frem til i går, ellers tilbageblikket én gang om dagen),
 * derefter historikken bagud i bidder, indtil `initialDays` afsluttede dage er hentet.
 * Perioden slutter senest i går. Hændelser slutter i dag.
 */
export function nextOnceSync(input: OnceRangeInput): Range | null {
  const today = Temporal.PlainDate.from(input.today);
  if (input.events) {
    const lookback = asWhole(input.lookbackDays, 2, 1, 60);
    return { ...range(today.subtract({ days: lookback - 1 }), today), incremental: true };
  }
  const end = today.subtract({ days: 1 });
  const lookback = asWhole(input.lookbackDays, input.weekday === 7 ? 14 : 3, 1, 60);
  const initial = asWhole(input.initialDays, defaultInitialSyncDays, 1, maxInitialSyncDays);
  const chunk = asWhole(input.chunkDays, defaultChunkDays, 1, 366);
  const window = end.subtract({ days: lookback - 1 });
  const earliest = end.subtract({ days: Math.max(initial, lookback) - 1 });
  const from = plainDate(input.synced.syncedFrom);
  const to = plainDate(input.synced.syncedTo);
  if (!from || !to || Temporal.PlainDate.compare(from, to) > 0) return range(later(earliest, end.subtract({ days: chunk - 1 })), end);
  if (Temporal.PlainDate.compare(to, end) < 0) {
    const start = later(earliest, earlier(to.add({ days: 1 }), window));
    return range(start, earlier(end, start.add({ days: chunk - 1 })));
  }
  if (input.synced.refreshedOn !== input.today) return range(later(earliest, window), end);
  if (Temporal.PlainDate.compare(from, earliest) > 0) {
    const stop = from.subtract({ days: 1 });
    return range(later(earliest, stop.subtract({ days: chunk - 1 })), stop);
  }
  return null;
}

/**
 * Lægger en gennemført periode til den sammenhængende hentede periode.
 * En periode, der ikke rører eller overlapper den hidtidige, ændrer den ikke (fx en manuel hentning langt tilbage).
 */
export function mergeSynced(previous: { syncedFrom?: unknown; syncedTo?: unknown }, done: { from: string; to: string }) {
  const from = plainDate(previous.syncedFrom);
  const to = plainDate(previous.syncedTo);
  const doneFrom = Temporal.PlainDate.from(done.from);
  const doneTo = Temporal.PlainDate.from(done.to);
  if (!from || !to) return { syncedFrom: done.from, syncedTo: done.to };
  const touches = Temporal.PlainDate.compare(doneFrom, to.add({ days: 1 })) <= 0 && Temporal.PlainDate.compare(doneTo, from.subtract({ days: 1 })) >= 0;
  if (!touches) return { syncedFrom: from.toString(), syncedTo: to.toString() };
  return { syncedFrom: earlier(from, doneFrom).toString(), syncedTo: later(to, doneTo).toString() };
}

/**
 * Kildens datodækning efter en synkronisering. En hentning af en ældre periode (fx historik i
 * bidder baglæns) må ikke flytte "til og med" tilbage i tiden: coveredTo er den seneste dato,
 * der nogensinde er hentet, og coveredFrom den tidligste. Uden ny dækning bevares den gamle.
 */
export function mergeCoverage(previous: { coveredFrom?: unknown; coveredTo?: unknown }, result: { coveredFrom?: string | null; coveredTo?: string | null }) {
  const pick = (a: Temporal.PlainDate | null, b: Temporal.PlainDate | null, choose: (x: Temporal.PlainDate, y: Temporal.PlainDate) => Temporal.PlainDate) =>
    a && b ? choose(a, b).toString() : (a ?? b)?.toString() ?? null;
  return {
    coveredFrom: pick(plainDate(previous.coveredFrom), plainDate(result.coveredFrom), earlier),
    coveredTo: pick(plainDate(previous.coveredTo), plainDate(result.coveredTo), later),
  };
}

/** Jobnøgle for én once-periode. Samme periode samme dag giver samme job og hentes ikke igen. */
export function onceSyncKey(connectionId: string, period: { from: string; to: string }) {
  return `once:${connectionId}:${period.from}:${period.to}`;
}

export type QueueState = { running: number; due: number; later: number };
/** Køen er færdig, når intet kører, og intet forfalder inden for den korte ventetid. */
export function queueDrained(state: QueueState, inFlight: number) {
  return state.running === 0 && state.due === 0 && inFlight === 0;
}

export type OnceOutcome = { failed: number; timedOut: boolean; error?: boolean };
/** 0: alt behandlet. 1: et job fejlede, eller workeren fejlede. 2: maks. køretid nået med job tilbage. */
export function onceExitCode(outcome: OnceOutcome) {
  if (outcome.error || outcome.failed > 0) return 1;
  return outcome.timedOut ? 2 : 0;
}
