import { closeDatabase, connection } from '../src/db/client'
import { cancelJob, stopBoss } from '../src/server/queue'
import { cancellationAllowed, formatQueueReport, parseQueueArgs, readQueueSnapshot } from '../src/server/queue-report'

// Viser køen før første kørsel. Læser kun, medmindre --cancel-waiting og --confirm=<antal> er angivet.
//   pnpm queue:status
//   pnpm queue:status --cancel-waiting [--kind=sync,export]            (viser, hvad der ville blive annulleret)
//   pnpm queue:status --cancel-waiting [--kind=sync,export] --confirm=12
// Annullering sletter intet: jobbene får tilstanden cancelled og kan genstartes i appen.
try {
  const args = parseQueueArgs(process.argv.slice(2))
  const { pool } = await connection()
  const client = await pool.connect()
  let ids: string[]
  try {
    const snapshot = await readQueueSnapshot(client, args.kinds)
    ids = snapshot.ids
    console.log(formatQueueReport(snapshot.rows, snapshot.totals, snapshot.boss, snapshot.bossAvailable))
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
