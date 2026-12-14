import { closeDatabase, connection } from '../src/db/client'
import { cancelJob, stopBoss } from '../src/server/queue'
import { cancellationAllowed, formatQueueReport, parseQueueArgs, waitingStates, type QueueRow } from '../src/server/queue-report'

// Viser køen før første kørsel. Læser kun, medmindre --cancel-waiting og --confirm=<antal> er angivet.
//   pnpm queue:status
//   pnpm queue:status --cancel-waiting [--kind=sync,export]            (viser, hvad der ville blive annulleret)
//   pnpm queue:status --cancel-waiting [--kind=sync,export] --confirm=12
// Annullering sletter intet: jobbene får tilstanden cancelled og kan genstartes i appen.
try {
  const args = parseQueueArgs(process.argv.slice(2))
  const { pool } = await connection()
  const client = await pool.connect()
  let rows: QueueRow[]
  let ids: string[]
  try {
    await client.query('begin read only')
    rows = (await client.query<QueueRow>(`select kind, state, count(*)::int as count, min(created_at)::text as oldest,
      min(due_at) filter (where state in ('queued','retry_wait'))::text as "nextDue"
      from growth_job where state = any($1) group by kind, state order by kind, state`, [waitingStates])).rows
    const totals = (await client.query<{ state: string; count: number }>('select state, count(*)::int as count from growth_job group by state order by state')).rows
    const boss = (await client.query<{ name: string; state: string; count: number }>(
      `select name, state::text as state, count(*)::int as count from pgboss.job where state in ('created','retry','active') group by name, state order by name, state`,
    ).catch(() => ({ rows: [] }))).rows
    ids = (await client.query<{ id: string }>(`select id from growth_job where state in ('queued','retry_wait') and ($1::text[] is null or kind = any($1)) order by created_at`, [args.kinds])).rows.map(row => row.id)
    await client.query('commit')
    console.log(formatQueueReport(rows, totals, boss))
  } finally {
    client.release()
  }
  if (args.cancel) {
    const scope = args.kinds ? `af typen ${args.kinds.join(', ')}` : 'af alle typer'
    if (!cancellationAllowed(args, ids.length)) {
      console.log(ids.length
        ? `\nIntet er ændret. ${ids.length} ventende job ${scope} ville blive annulleret (kørende job berøres ikke). Bekræft med --confirm=${ids.length}.`
        : `\nIntet er ændret. Der er ingen ventende job ${scope}.`)
      if (ids.length) process.exitCode = 1
    } else {
      for (const id of ids) await cancelJob(id)
      console.log(`\n${ids.length} ventende job ${scope} er annulleret. Intet er slettet.`)
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Køen kunne ikke læses. Se databaseforbindelsen.')
  process.exitCode = 1
} finally {
  await stopBoss().catch(() => undefined)
  await closeDatabase()
}
