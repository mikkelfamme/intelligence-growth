import { restoreDatabase } from '../src/db/backup'
import { AppError } from '../src/db/errors'

// Brug: tsx scripts/restore.ts <backupfil.agb> [--convert-from=development]
// --convert-from=development flytter en backup fra det lokale arbejdsrum til en production-database.
try {
  const args = process.argv.slice(2)
  const file = args.find(arg => !arg.startsWith('--'))
  const option = args.find(arg => arg.startsWith('--convert-from='))
  const unknown = args.filter(arg => arg.startsWith('--') && arg !== option)
  if (!file) throw new AppError('restore_file_required', 'Angiv den krypterede backupfil som argument.')
  if (unknown.length) throw new AppError('restore_option_unknown', `Ukendt valg: ${unknown.join(', ')}.`)
  console.log(JSON.stringify(await restoreDatabase(file, { convertFrom: option?.slice('--convert-from='.length) })))
} catch (error) {
  console.error(error instanceof AppError ? error.message : 'Gendannelse mislykkedes. Se målforbindelsen, backupfilen og artefaktmappen.')
  process.exitCode = 1
}
