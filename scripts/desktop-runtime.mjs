import { createHash, randomBytes } from "node:crypto";
import { cp, lstat, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";

const windows = process.platform === "win32";
const canonicalCase = (name) => windows ? name.toLowerCase() : name;

export function desktopOptions(env) {
  const directory = env.GROWTH_DESKTOP_DIRECTORY;
  const profile = env.GROWTH_DESKTOP_PROFILE;
  const token = env.GROWTH_DESKTOP_TOKEN;
  const importRoot = env.GROWTH_DESKTOP_IMPORT_ROOT;
  if (!directory || !isAbsolute(directory) || !["workspace", "demo"].includes(profile)
      || !/^[A-Za-z0-9_-]{43}$/.test(token ?? "")) {
    throw new Error("Start programmet igen fra genvejen for at åbne en gyldig lokal profil.");
  }
  if (importRoot && (profile !== "demo" || !isAbsolute(importRoot))) {
    throw new Error("Vælg den tidligere projektmappe til import i demoprofilen.");
  }
  return { directory: resolve(directory), profile, token, importRoot };
}

export function browserWorkspaceOptions(env) {
  if (!env.LOCALAPPDATA || !isAbsolute(env.LOCALAPPDATA)) {
    throw new Error("Windows-brugerens lokale datamappe blev ikke fundet.");
  }
  return {
    directory: join(env.LOCALAPPDATA, "IntelligenceGrowth", "Data", "Workspace"),
    profile: "workspace",
    token: randomBytes(32).toString("base64url"),
    browserCode: randomBytes(32).toString("base64url"),
  };
}

const workspaceEnvironmentKeys = new Set([
  "ALLUSERSPROFILE", "APPDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "LANG", "LC_ALL", "LOCALAPPDATA",
  "NUMBER_OF_PROCESSORS", "OS", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL", "PROCESSOR_REVISION", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "PROGRAMW6432", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR",
  // Prepared native tools and the matching Linux verification runtime use these paths.
  "ANALYTICS_WINDOWS_DLL_DIRECTORY", "LD_LIBRARY_PATH", "NODE_USE_SYSTEM_CA", "UV_SYSTEM_CERTS",
]);

export function browserWorkspaceEnvironment(env) {
  return Object.fromEntries(Object.entries(env).flatMap(([name, value]) => {
    const key = name.toUpperCase();
    return workspaceEnvironmentKeys.has(key) ? [[key, value]] : [];
  }));
}

const readSourceKeys = new Set([
  "GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_DEVELOPER_TOKEN",
  "GOOGLE_ADS_LOGIN_CUSTOMER_ID", "GOOGLE_ADS_REFRESH_TOKEN", "META_ACCESS_TOKEN",
  "GA4_USE_ADC", "GA4_QUOTA_PROJECT_ID", "SEARCH_CONSOLE_USE_ADC", "KLAVIYO_PRIVATE_API_KEY", "KLAVIYO_TEST_SEGMENT_ID",
  "MICROSOFT_ADS_ACCOUNT_ID", "MICROSOFT_ADS_CUSTOMER_ID", "MICROSOFT_ADS_CLIENT_ID", "MICROSOFT_ADS_CLIENT_SECRET",
  "MICROSOFT_ADS_REFRESH_TOKEN", "MICROSOFT_ADS_DEVELOPER_TOKEN", "OPENAI_ADS_ACCOUNT_ID", "OPENAI_ADS_API_KEY",
]);

export async function workspaceReadSourceEnvironment(directory) {
  const filename = join(directory, "Live-Connections.env");
  const settings = { GROWTH_WORKSPACE_LIVE_SOURCES: "true" };
  try {
    const info = await lstat(filename);
    if (!info.isFile() || info.size > 32_768) throw new Error();
    const file = parseEnv(await readFile(filename, "utf8"));
    for (const [name, value] of Object.entries(file)) {
      if (readSourceKeys.has(name) && value && value.length <= 4096 && !/[\r\n\0]/.test(value)) settings[name] = value;
    }
  } catch (error) {
    if (error.code !== "ENOENT") settings.GROWTH_WORKSPACE_SOURCE_SETTINGS_ERROR = "true";
  }
  return settings;
}

export function monitorDesktopInput(input) {
  const controller = new AbortController();
  const reader = createInterface({ input, terminal: false });
  reader.on("line", (line) => {
    if (line === "STOP") controller.abort();
  });
  reader.on("close", () => controller.abort());
  return {
    signal: controller.signal,
    close: () => reader.close(),
  };
}

export async function acquireLauncher(directory) {
  // Keep the identifier compatible with Start-Demo.cmd from previous releases.
  const hash = createHash("sha256").update(canonicalCase(directory)).digest("hex").slice(0, 24);
  const name = "intelligence-growth-demo-" + hash;
  const socketPath = windows ? "\\\\.\\pipe\\" + name : join(tmpdir(), name + ".sock");
  const server = createServer((socket) => socket.end());
  try {
    await new Promise((done, fail) => server.once("error", fail).listen(socketPath, done));
    server.unref();
    return server;
  } catch (error) {
    if (error.code === "EADDRINUSE") return undefined;
    throw error;
  }
}

export async function readJson(filename) {
  try { return JSON.parse(await readFile(filename, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

export async function moveWithLockRetry(source, destination) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      if (attempt === 4 || !["EACCES", "EPERM", "EBUSY"].includes(error.code)) throw error;
      await delay(100 * 2 ** attempt);
    }
  }
}

export async function readDatabaseSettings(filename) {
  try {
    return await readJson(filename);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("Den lokale databaseopsætning kan ikke læses.");
    throw error;
  }
}

export function validateDatabaseSettings(settings) {
  const key = (value) => typeof value === "string" && /^[A-Za-z0-9+/]{43}=$/.test(value);
  if (!settings || !/^[0-9a-f]{48}$/.test(settings.password)
      || !Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535
      || ![settings.appKey, settings.identityKey, settings.backupKey].every(key)) {
    throw new Error("Den lokale databaseopsætning kan ikke læses.");
  }
}

const exists = (path) => lstat(path).then(() => true, (error) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

async function ordinaryEntry(path) {
  const entry = await lstat(path);
  if (!entry.isFile() && !entry.isDirectory()) {
    throw new Error("Den gamle demo indeholder en genvej eller en filtype, som programmet ikke kan importere.");
  }
  return entry;
}

function containsPath(base, path) {
  const relation = relative(canonicalCase(base), canonicalCase(path));
  return !relation || (!isAbsolute(relation) && relation !== ".." && !relation.startsWith(".." + sep));
}

async function verifyPortableStore(source) {
  const settings = join(source, "database-settings.json");
  const data = join(source, "postgres-data");
  if (!await exists(settings) || !await exists(data)) {
    throw new Error("Der mangler en lokal database. Vælg projektmappen fra den tidligere demo.");
  }
  if (!(await ordinaryEntry(settings)).isFile() || !(await ordinaryEntry(data)).isDirectory()) {
    throw new Error("Den gamle demo har et uventet databaseformat.");
  }
  const version = join(data, "PG_VERSION");
  const control = join(data, "global", "pg_control");
  const global = join(data, "global");
  if (!await exists(version) || !await exists(global)
      || !(await ordinaryEntry(global)).isDirectory() || !await exists(control)
      || !(await ordinaryEntry(control)).isFile() || !(await ordinaryEntry(version)).isFile()
      || (await readFile(version, "utf8")).trim() !== "18") {
    throw new Error("Den gamle demo har ingen komplet PostgreSQL 18-database at importere.");
  }
  if (await exists(join(data, "postmaster.pid"))) {
    throw new Error("Den gamle database er åben eller blev ikke lukket korrekt. Åbn den gamle demo, og luk den med Ctrl+C før import.");
  }
  validateDatabaseSettings(await readDatabaseSettings(settings));
  return data;
}

export async function importPortableStore({ importRoot, directory, signal, checkOffline }) {
  signal.throwIfAborted();
  const nestedSource = join(importRoot, "work", "windows-demo");
  const requestedSource = canonicalCase(basename(importRoot)) === "windows-demo" && !await exists(nestedSource)
    ? importRoot : nestedSource;
  const source = await realpath(requestedSource).catch((error) => {
    if (error.code === "ENOENT") throw new Error("Den valgte mappe indeholder ingen tidligere Windows-demo.");
    throw error;
  });
  const profile = await realpath(directory);
  if (containsPath(source, profile) || containsPath(profile, source)) {
    throw new Error("Vælg den gamle projektmappe uden for programmets nye datamappe.");
  }
  const store = join(directory, "store");
  const marker = ".portable-demo-import.json";
  const importId = createHash("sha256").update(canonicalCase(source)).digest("hex");
  let importedAlready = false;
  if (await exists(store)) {
    const existingImport = await readJson(join(store, marker));
    importedAlready = existingImport?.source === importId;
    if (!importedAlready && (await readdir(store)).length) {
      throw new Error("Der findes allerede data i den installerede demoprofil. Importen ændrede ingen filer.");
    }
    if (!importedAlready) await rmdir(store);
  }

  const locks = [];
  let stage;
  try {
    for (const path of new Set([canonicalCase(resolve(requestedSource)), canonicalCase(source)])) {
      const lock = await acquireLauncher(path);
      if (!lock) throw new Error("Den gamle demo kører. Luk dens startvindue med Ctrl+C før import.");
      locks.push(lock);
    }
    const sourceData = await verifyPortableStore(source);
    await checkOffline(sourceData);
    // A previous attempt already committed this copy but did not reach readiness.
    if (importedAlready) return;
    stage = await mkdtemp(join(directory, ".portable-demo-import-"));
    for (const name of ["postgres-data", "database-settings.json", "artifacts", "backups", "exports"]) {
      const entry = join(source, name);
      if (!await exists(entry)) continue;
      await cp(entry, join(stage, name), {
        recursive: true, force: false, errorOnExist: true,
        filter: async (path) => {
          signal.throwIfAborted();
          await ordinaryEntry(path);
          return true;
        },
      });
    }
    // An independently started PostgreSQL instance would invalidate the copy.
    await verifyPortableStore(source);
    await checkOffline(sourceData);
    signal.throwIfAborted();
    await writeFile(join(stage, marker), JSON.stringify({ source: importId }) + "\n", { mode: 0o600 });
    await moveWithLockRetry(stage, store);
    stage = undefined;
  } finally {
    try {
      if (stage) await rm(stage, { recursive: true, force: true });
    } finally {
      for (const lock of locks) lock.close();
    }
  }
}
