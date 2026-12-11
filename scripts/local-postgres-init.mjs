import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

async function entryIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function incompleteDatabase(data) {
  return new Error(`PostgreSQL-mappen "${data}" er ufuldstændig. Undersøg mappen før næste opstart.`);
}

async function hasDatabase(data) {
  const folder = await entryIfPresent(data);
  if (!folder) return false;
  if (!folder.isDirectory()) {
    throw new Error(`PostgreSQL-data skal ligge i en almindelig mappe på "${data}".`);
  }

  const versionFile = join(data, "PG_VERSION");
  const version = await entryIfPresent(versionFile);
  if (!version) {
    if ((await readdir(data)).length) throw incompleteDatabase(data);
    return false;
  }
  if (!version.isFile()) throw incompleteDatabase(data);
  if ((await readFile(versionFile, "utf8")).trim() !== "18") {
    throw new Error("Denne startfil kræver en PostgreSQL 18-database.");
  }

  const global = join(data, "global");
  if (!(await entryIfPresent(global))?.isDirectory()) throw incompleteDatabase(data);
  const control = await entryIfPresent(join(global, "pg_control"));
  if (!control?.isFile() || !control.size) throw incompleteDatabase(data);
  return true;
}

export async function initializeDatabase({ directory, data, postgresBin, password, cwd, env, signal, execute }) {
  signal?.throwIfAborted();
  if (await hasDatabase(data)) return;

  // PostgreSQL creates its final data directory in place. Only the password file is temporary.
  const staging = await mkdtemp(join(directory, ".initdb-"));
  const secret = join(staging, "password.txt");
  const program = join(postgresBin, process.platform === "win32" ? "initdb.exe" : "initdb");
  try {
    await writeFile(secret, password + "\n", { mode: 0o600, flag: "wx" });
    signal?.throwIfAborted();
    await execute(program, [
      "-D", data, "--username", "growth", "--pwfile", secret, "--auth", "scram-sha-256", "--encoding", "UTF8", "--locale", "C",
    ], { cwd, env, signal, stage: "Oprettelse af den lokale database" });
    if (!(await hasDatabase(data))) throw incompleteDatabase(data);
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
      console.warn("Den midlertidige databaseopsætning kunne ikke ryddes op i den lokale datamappe.");
    });
  }
}
