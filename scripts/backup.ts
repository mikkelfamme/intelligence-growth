import { backupDatabase } from '../src/db/backup'
import { closeDatabase } from '../src/db/client'
import { AppError } from '../src/db/errors'

try {
  console.log(JSON.stringify(await backupDatabase()))
} catch (error) {
  console.error(error instanceof AppError ? error.message : 'Backup mislykkedes. Se databaseforbindelsen og destinationen.')
  process.exitCode = 1
} finally {
  await closeDatabase()
}
