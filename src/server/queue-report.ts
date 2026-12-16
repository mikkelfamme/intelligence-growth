import { jobKinds } from "./queue";

// Rapport over køen til `pnpm queue:status`. Viser kun antal, typer, tilstande og datoer, aldrig jobbenes indhold.

export const waitingStates = ["queued", "retry_wait", "running"] as const;
export type QueueRow = { kind: string; state: string; count: number; oldest: string | null; nextDue: string | null };
export type QueueArgs = { cancel: boolean; kinds: string[] | null; confirm: number | null };

export function parseQueueArgs(argv: string[]): QueueArgs {
  const value = (name: string) => argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const kinds = value("kind")?.split(",").map(kind => kind.trim()).filter(Boolean) ?? null;
  for (const kind of kinds ?? []) if (!(jobKinds as readonly string[]).includes(kind)) throw new Error(`Ukendt jobtype: ${kind}. Gyldige: ${jobKinds.join(", ")}.`);
  const confirmText = value("confirm");
  const confirm = confirmText === undefined ? null : Number(confirmText);
  if (confirm !== null && (!Number.isInteger(confirm) || confirm < 0)) throw new Error("--confirm skal være antallet af job, der annulleres.");
  return { cancel: argv.includes("--cancel-waiting"), kinds, confirm };
}

const day = (value: string | null) => value ? value.slice(0, 10) : "–";

export type QueueTotal = { state: string; count: number };
export type BossRow = { name: string; state: string; count: number };
export type QueueSnapshot = { rows: QueueRow[]; totals: QueueTotal[]; boss: BossRow[]; bossAvailable: boolean; ids: string[] };
/** Det, læsningen bruger af en databaseforbindelse. En pg-PoolClient opfylder den. */
export type QueueReader = { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> };

/**
 * Læser køen i én read only-transaktion. pg-boss opretter sit skema først, når workeren starter.
 * Derfor tjekkes `pgboss.job` med to_regclass, før tabellen læses: en fejlet forespørgsel ville
 * ellers gøre hele transaktionen ugyldig ("current transaction is aborted").
 */
export async function readQueueSnapshot(client: QueueReader, kinds: string[] | null): Promise<QueueSnapshot> {
  await client.query("begin read only");
  try {
    const rows = (await client.query(`select kind, state, count(*)::int as count, min(created_at)::text as oldest,
      min(due_at) filter (where state in ('queued','retry_wait'))::text as "nextDue"
      from growth_job where state = any($1) group by kind, state order by kind, state`, [waitingStates])).rows as QueueRow[];
    const totals = (await client.query("select state, count(*)::int as count from growth_job group by state order by state")).rows as QueueTotal[];
    const present = (await client.query("select to_regclass('pgboss.job') is not null as present")).rows as { present: boolean }[];
    const bossAvailable = present[0]?.present === true;
    const boss = bossAvailable ? (await client.query(
      `select name, state::text as state, count(*)::int as count from pgboss.job where state in ('created','retry','active') group by name, state order by name, state`,
    )).rows as BossRow[] : [];
    const ids = ((await client.query(`select id from growth_job where state in ('queued','retry_wait') and ($1::text[] is null or kind = any($1)) order by created_at`, [kinds])).rows as { id: string }[]).map(row => row.id);
    await client.query("commit");
    return { rows, totals, boss, bossAvailable, ids };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

export function formatQueueReport(rows: QueueRow[], totals: QueueTotal[], boss: BossRow[], bossAvailable = true) {
  const lines = ["Ventende og kørende job (type · tilstand · antal · ældste oprettet · næste forfald):"];
  if (!rows.length) lines.push("  Ingen.");
  for (const row of rows) lines.push(`  ${row.kind} · ${row.state} · ${row.count} · ${day(row.oldest)} · ${day(row.nextDue)}`);
  lines.push("Alle job efter tilstand:", ...(totals.length ? totals.map(row => `  ${row.state}: ${row.count}`) : ["  Ingen."]));
  lines.push("pg-boss (kø · tilstand · antal):", ...(!bossAvailable ? ["  Ikke oprettet endnu. pg-boss opretter sit skema, første gang workeren starter."]
    : boss.length ? boss.map(row => `  ${row.name} · ${row.state} · ${row.count}`) : ["  Ingen."]));
  return lines.join("\n");
}

/** Annullering kræver, at --confirm er præcis det antal job, der findes nu. Ellers ændres intet. */
export function cancellationAllowed(args: QueueArgs, matching: number) {
  return args.cancel && args.confirm !== null && args.confirm === matching && matching > 0;
}
