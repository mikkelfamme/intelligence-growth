import { open } from "node:fs/promises";
import { closeDatabase } from "../src/db/client";
import { AppError } from "../src/db/errors";
import { importObservedExtracts, observedImportBytes } from "../src/server/observed-import";

async function readExtractFile(filename: string) {
  const file = await open(filename, "r").catch(() => {
    throw new AppError("observed_extract_unreadable", "Filen med kildeudtræk kunne ikke åbnes.", 422);
  });
  try {
    const stat = await file.stat();
    const { size } = stat;
    if (!stat.isFile() || size < 1 || size > observedImportBytes) {
      throw new AppError("observed_extract_size", "Filen med kildeudtræk må højst fylde 16 MB og skal indeholde data.", 422);
    }
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== size) throw new AppError("observed_extract_unreadable", "Filen blev ændret under indlæsningen.", 422);
    try {
      return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8").replace(/^\uFEFF/, "")) as unknown;
    } catch {
      throw new AppError("observed_extract_json", "Filen med kildeudtræk skal være JSON.", 422);
    }
  } finally {
    await file.close();
  }
}

try {
  const filename = process.argv[2];
  if (!filename || process.argv.length !== 3) {
    throw new AppError("observed_extract_path", "Angiv én fil med kildeudtræk.");
  }
  const result = await importObservedExtracts(await readExtractFile(filename));
  console.log(`Indlæste kildeudtræk med ${result.rows} rækker fra ${result.extracts.length} kilde- og kontoudtræk.`);
} catch (error) {
  console.error(error instanceof AppError ? error.message : "Kildeudtræk kunne ikke indlæses. Tidligere data er bevaret.");
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
