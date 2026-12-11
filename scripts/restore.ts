import { restoreDatabase } from '../src/db/backup'
import { AppError } from '../src/db/errors'

try {
  const file = process.argv[2]
  if (!file) throw new AppError('restore_file_required', 'Angiv den krypterede backupfil som argument.')
  console.log(JSON.stringify(await restoreDatabase(file)))
} catch (error) {
  console.error(error instanceof AppError ? error.message : 'Gendannelse mislykkedes. Se målforbindelsen, backupfilen og artefaktmappen.')
  process.exitCode = 1
}
