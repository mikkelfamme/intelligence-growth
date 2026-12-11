import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { demoInstance, demoVersion, runningDemo } from "./demo-release.mjs";
import {
  acquireLauncher, browserWorkspaceEnvironment, browserWorkspaceOptions, desktopOptions, importPortableStore,
  monitorDesktopInput, moveWithLockRetry, readDatabaseSettings, readJson, validateDatabaseSettings, workspaceReadSourceEnvironment,
} from "./desktop-runtime.mjs";
import { initializeDatabase } from "./local-postgres-init.mjs";
import { fileDigest, installArchive } from "./windows-tool-cache.mjs";

const windows = process.platform === "win32";
const executable = (folder, name) => join(folder, name + (windows ? ".exe" : ""));
// App-only updates can reuse the verified native tools and Python downloads.
const workspaceToolsetVersion = "1.5.1";
// Node's --import resolves ESM URLs. A Windows drive path is parsed as a URL scheme.
export const desktopChildImportUrl = new URL("./desktop-child.mjs", import.meta.url).href;
const postgresArchive = {
  url: "https://get.enterprisedb.com/postgresql/postgresql-18.3-1-windows-x64-binaries.zip",
  sha256: "4da1a93cbc69e99936616d53c34466f79e4295fc56134ce4a395e88351213d60",
};
const uvArchive = {
  url: "https://github.com/astral-sh/uv/releases/download/0.13.9/uv-x86_64-pc-windows-msvc.zip",
  sha256: "edd61f7f5728a56cc62455386661860bdfc7bab65872f39b0c25bdcc1d8e1beb",
};
const visualRuntimeArchive = {
  url: "https://download.microsoft.com/download/4/7/c/47c6134b-d61f-4024-83bd-b9c9ea951c25/Microsoft.VCLibs.x64.14.00.Desktop.appx",
  sha256: "b56a9101f706f9d95f815f5b7fa6efbac972e86573d378b96a07cff5540c5961",
};
const pnpmArchive = {
  url: "https://registry.npmjs.org/pnpm/-/pnpm-11.25.0.tgz",
  sha256: "33dd0748f27e7916c4f1c8b6943461983e3453b06bbda6312a6280130b4881e5",
};

function clearDesktopEnvironment(env) {
  for (const name of Object.keys(env)) if (name.toUpperCase().startsWith("GROWTH_DESKTOP_")) delete env[name];
  return env;
}

function startProcess(program, args, { cwd, env, capture = false, signal, desktopService = false } = {}) {
  const stdio = capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"];
  if (desktopService) stdio.push("ipc");
  const child = spawn(program, args, {
    cwd, env, signal: desktopService ? undefined : signal, windowsHide: true, stdio,
  });
  let stdout = "";
  child.stdout?.on("data", (chunk) => { stdout += chunk; });
  child.stderr?.resume();
  const result = new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", (code) => done({ code, stdout }));
  });
  // Cleanup also waits for children whose startup was interrupted.
  result.catch(() => {});
  return { child, result };
}

async function stopDesktopChild({ child, result }) {
  if (child.connected) child.send("STOP", () => {});
  const timeout = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }, 12000);
  try {
    await result;
  } finally {
    clearTimeout(timeout);
  }
}

async function run(program, args, options = {}) {
  const result = await startProcess(program, args, options).result;
  if (result.code !== 0 && !options.allowFailure) {
    throw new Error((options.stage || basename(program)) + " afsluttede med status " + (result.code ?? "ukendt") + ".");
  }
  return result;
}

async function prepareWindows(root, directory, signal, desktop = false, baseEnv = process.env) {
  const tools = join(directory, "tools");
  await mkdir(tools, { recursive: true });
  const install = { root, tools, env: baseEnv, signal, execute: run };
  const visualRuntime = await installArchive({
    ...install, name: "Microsoft-VCLibs-14.0.33321.0", archive: visualRuntimeArchive,
    requiredPaths: ["vcruntime140.dll", "msvcp140.dll"],
  });
  const postgres = await installArchive({
    ...install, name: "PostgreSQL-18.3", archive: postgresArchive, archiveRoot: "pgsql",
    requiredPaths: ["initdb", "pg_ctl", "postgres", "psql", "createdb", "pg_dump", "pg_restore", "pg_controldata"].map(name => join("bin", name + ".exe")),
    entries: ["--exclude", "*.pdb", "pgsql/bin", "pgsql/lib", "pgsql/share"],
  });
  const uvFolder = await installArchive({
    ...install, name: "uv-0.13.9", archive: uvArchive, requiredPaths: ["uv.exe"],
  });
  const postgresBin = join(postgres, "bin");
  const node = process.execPath;
  const env = {
    ...baseEnv, NODE_USE_SYSTEM_CA: "1", UV_SYSTEM_CERTS: "true",
    UV_PYTHON_INSTALL_DIR: join(directory, "python"), UV_CACHE_DIR: join(directory, "uv-cache"),
    ANALYTICS_WINDOWS_DLL_DIRECTORY: visualRuntime,
    PATH: [dirname(node), visualRuntime, postgresBin, uvFolder, baseEnv.PATH].join(delimiter),
  };
  const cachedPnpm = join(tools, "pnpm-11.25.0", "node_modules", "pnpm", "bin", "pnpm.cjs");
  const pnpm = existsSync(cachedPnpm) ? cachedPnpm : join(await installArchive({
    ...install, name: "pnpm-cli-11.25.0", archive: pnpmArchive, archiveRoot: "package",
    requiredPaths: [join("bin", "pnpm.cjs"), "package.json"],
  }), "bin", "pnpm.cjs");
  const python = join(root, "analytics", ".venv", "Scripts", "python.exe");
  const marker = join(directory, "prepared.json");
  const fingerprint = desktop ? [
    root, demoVersion, process.version, await fileDigest(join(root, "pnpm-lock.yaml")), await fileDigest(join(root, "analytics", "uv.lock")),
  ].join(":") : undefined;
  if (desktop && existsSync(pnpm) && existsSync(python) && existsSync(join(root, "node_modules", "next", "dist", "bin", "next"))
      && existsSync(join(root, "node_modules", "tsx", "dist", "loader.mjs"))) {
    const cached = await readJson(marker).catch(() => undefined);
    if (cached?.fingerprint === fingerprint && typeof cached.pythonBase === "string"
        && existsSync(join(cached.pythonBase, "python.exe"))) {
      env.PATH = [cached.pythonBase, env.PATH].join(delimiter);
      return { postgresBin, python, env };
    }
  }
  console.log("Installerer de låste app- og analysepakker …");
  await run(node, [pnpm, "install", "--frozen-lockfile"], { cwd: root, env, signal, stage: "Installation af appen" });
  await run(executable(uvFolder, "uv"), ["sync", "--project", "analytics", "--locked", "--python", "3.12.14", "--managed-python"], {
    cwd: root, env, signal, stage: "Installation af analysepakkerne",
  });
  const basePython = await run(python, ["-c", "import sys; print(sys.base_prefix)"], {
    cwd: root, env, signal, capture: true, stage: "Kontrol af Python",
  });
  const pythonBase = basePython.stdout.trim();
  env.PATH = [pythonBase, env.PATH].join(delimiter);
  await run(python, ["-c", "import growth_analytics, scipy, statsmodels, tensorflow; from meridian.model.model import Meridian"], {
    cwd: join(root, "analytics"), env: { ...env, TF_CPP_MIN_LOG_LEVEL: "3" }, signal, stage: "Kontrol af den komplette analysemotor",
  });
  if (desktop) await writeFile(marker, JSON.stringify({ fingerprint, pythonBase }) + "\n", { mode: 0o600 });
  return { postgresBin, python, env };
}

async function choosePort(preferred) {
  const listen = (port) => new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => {
      const chosen = server.address().port;
      server.close((error) => error ? fail(error) : done(chosen));
    });
  });
  try { return await listen(preferred); }
  catch (error) {
    if (error.code !== "EADDRINUSE" && error.code !== "EACCES") throw error;
    return listen(0);
  }
}

export async function runNativeDemo({ root, directory, prepare, show, compile = false, desktop, runtimeDirectory, stopSignal }) {
  stopSignal?.throwIfAborted();
  const browser = desktop?.profile === "workspace" && desktop.browserCode;
  if (browser && [".env", ".env.local", ".env.production", ".env.production.local"].some(name => existsSync(join(root, name)))) {
    throw new Error("Pak Windows-arbejdsrummet ud i en separat mappe uden serverens miljøfiler.");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const instance = demoInstance(directory);
  const overview = (base) => base + "/overview?version=" + demoVersion;
  const runtimeFile = join(directory, "runtime.json");
  const mode = desktop?.profile === "workspace" ? "development" : "demo";
  const databaseName = mode === "demo" ? "intelligence_demo" : "intelligence_workspace";
  const launcher = await acquireLauncher(directory);
  if (!launcher) {
    if (desktop) throw new Error("Denne profil er allerede ved at starte eller er åben i et andet vindue.");
    const existing = await readJson(runtimeFile).catch(() => undefined);
    if (Number.isInteger(existing?.webPort) && existing.webPort > 0 && existing.webPort <= 65535) {
      const base = "http://127.0.0.1:" + existing.webPort;
      const status = await runningDemo(base, instance);
      if (status === "ready") { show(overview(base)); return; }
      if (status === "different-version" || status === "different-installation") {
        throw new Error("Der kører allerede en anden udgave af demoen i denne projektmappe. Luk dens startvindue, og åbn Start-Demo.cmd igen.");
      }
    }
    console.log("Demoen er allerede ved at starte i et andet vindue.");
    return;
  }

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  stopSignal?.addEventListener("abort", stop, { once: true });
  if (stopSignal?.aborted) stop();
  const signal = controller.signal;
  const children = [];
  const store = desktop ? join(directory, "store") : directory;
  const data = join(store, "postgres-data");
  let database;
  let runtimeLock;
  try {
    signal.throwIfAborted();
    if (runtimeDirectory) {
      await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
      runtimeLock = await acquireLauncher(runtimeDirectory);
      if (!runtimeLock) throw new Error("Vent på, at den anden profil er lukket, og prøv igen.");
    }
    await rm(runtimeFile, { force: true });
    const { postgresBin, python, env: preparedEnv } = await prepare(signal);
    const env = browser ? browserWorkspaceEnvironment(preparedEnv) : preparedEnv;
    const context = { cwd: root, env, signal };
    if (desktop?.importRoot) {
      console.log("Importerer data fra den tidligere demo …");
      const checkOffline = async (sourceData) => {
        const status = await run(executable(postgresBin, "pg_controldata"), [sourceData], {
          ...context, env: { ...env, LC_ALL: "C", LANG: "C" }, capture: true, allowFailure: true,
        });
        if (status.code !== 0 || !/^Database cluster state:\s+shut down\s*$/m.test(status.stdout)) {
          throw new Error("Den gamle database skal være komplet og lukket korrekt. Afslut den gamle demo med Ctrl+C før import.");
        }
      };
      await importPortableStore({ importRoot: desktop.importRoot, directory, signal, checkOffline });
    }
    await mkdir(store, { recursive: true, mode: 0o700 });
    const settingsFile = join(store, "database-settings.json");
    const stored = await readDatabaseSettings(settingsFile);
    if (!stored) {
      const existing = await readdir(data).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      if (existing.length) throw new Error("Den lokale database findes, men database-settings.json mangler. Gendan databasens oprindelige opsætning, før du starter igen.");
    }
    const settings = stored ?? {
      password: randomBytes(24).toString("hex"), port: 55432,
      appKey: randomBytes(32).toString("base64"), identityKey: randomBytes(32).toString("base64"),
      backupKey: randomBytes(32).toString("base64"),
    };
    validateDatabaseSettings(settings);
    const saveSettings = async () => {
      const pending = await mkdtemp(join(store, ".db-settings-"));
      const updatedSettings = join(pending, "settings.json");
      try {
        await writeFile(updatedSettings, JSON.stringify(settings) + "\n", { mode: 0o600, flag: "wx" });
        await moveWithLockRetry(updatedSettings, settingsFile);
      } catch (error) {
        throw new Error("Den lokale databaseopsætning kunne ikke gemmes. Luk arbejdsrummet, og prøv opstarten igen.", { cause: error });
      } finally {
        await rm(pending, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 }).catch(() => {});
      }
    };
    if (!stored) await saveSettings();
    await initializeDatabase({ directory: store, data, postgresBin, password: settings.password, ...context, execute: run });
    const pgctl = executable(postgresBin, "pg_ctl");
    const status = await run(pgctl, ["-D", data, "status"], { ...context, capture: true, allowFailure: true });
    if (status.code !== 0 && status.code !== 3) throw new Error("PostgreSQL kunne ikke kontrollere den lokale database.");
    database = { pgctl, env };
    if (status.code === 3) {
      settings.port = await choosePort(settings.port);
      await saveSettings();
      signal.throwIfAborted();
      await run(pgctl, [
        "-D", data, "-l", join(directory, "postgres.log"), "-o",
        "-h 127.0.0.1 -p " + settings.port + " -c unix_socket_directories=", "-w", "-t", "60", "start",
      ], { cwd: root, env, stage: "Start af PostgreSQL" });
    }
    signal.throwIfAborted();

    const connection = ["-h", "127.0.0.1", "-p", String(settings.port), "-U", "growth", "-w"];
    const postgresContext = { ...context, env: { ...env, PGPASSWORD: settings.password } };
    const query = await run(executable(postgresBin, "psql"), [
      ...connection, "-d", "postgres", "-XAtqc", "SELECT 1 FROM pg_database WHERE datname = '" + databaseName + "'",
    ], { ...postgresContext, capture: true, stage: "Kontrol af den lokale database" });
    if (query.stdout.trim() !== "1") {
      await run(executable(postgresBin, "createdb"), [...connection, databaseName], {
        ...postgresContext, stage: "Oprettelse af den lokale database",
      });
    }

    const webPort = await choosePort(3000);
    const base = "http://127.0.0.1:" + webPort;
    const appEnv = clearDesktopEnvironment({
      ...env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
      APP_MODE: mode, APP_BASE_URL: base, APP_CODE_VERSION: demoVersion, APP_DEMO_INSTANCE: instance,
      DATABASE_URL: "postgresql://growth:" + settings.password + "@127.0.0.1:" + settings.port + "/" + databaseName,
      APP_ENCRYPTION_KEY: settings.appKey, IDENTITY_HMAC_KEY: settings.identityKey, BACKUP_ENCRYPTION_KEY: settings.backupKey,
      LIVE_EXTERNAL_ACTIONS: "false", AI_PROVIDER: "none", ANALYTICS_PYTHON: python,
      ANALYTICS_ARTIFACT_DIR: join(store, "artifacts"), BACKUP_DESTINATION: join(store, "backups"),
      APP_EXPORT_DIR: join(store, "exports"),
    });
    delete appEnv.PGTOOLS_CONTAINER;
    delete appEnv.APP_DEV_DIST_DIR;
    if (desktop) appEnv.DEMO_USE_REAL_TIME = "true";
    const app = { cwd: root, env: appEnv, signal };
    const node = process.execPath;
    const next = join(root, "node_modules", "next", "dist", "bin", "next");
    const buildDir = join(root, ".next");
    const buildMarker = join(buildDir, ".growth-built");
    const buildMatches = filename => readFile(join(buildDir, filename), "utf8")
      .then(text => text.trim() === demoVersion).catch(() => false);
    if (compile && (!desktop || !await buildMatches("BUILD_ID") || !await buildMatches(".growth-built")
        || !existsSync(join(buildDir, "required-server-files.json")))) {
      console.log("Klargør programversion " + demoVersion + " …");
      await rm(buildMarker, { force: true });
      await run(node, [next, "build"], { ...app, stage: "Klargøring af webappen" });
      await writeFile(buildMarker, demoVersion + "\n");
    }
    await run(node, ["--import", "tsx", "scripts/migrate.ts"], { ...app, stage: "Databasemigration" });
    if (mode === "demo") await run(node, ["--import", "tsx", "scripts/seed.ts"], { ...app, stage: "Indlæsning af demodata" });
    const observedFile = join(root, "Observed-Data.json");
    if (desktop?.profile === "workspace" && !browser && existsSync(observedFile)) {
      console.log("Indlæser dokumenterede kildetal …");
      await run(node, ["--import", "tsx", "scripts/import-observed-snapshot.ts", observedFile], { ...app, stage: "Indlæsning af kildetal" });
    }
    const childImports = desktop ? ["--import", desktopChildImportUrl] : [];
    const workerStartedAt = desktop ? Date.now() : undefined;
    const sourceEnv = browser ? await workspaceReadSourceEnvironment(directory) : {};
    const runtimeEnv = { ...appEnv, ...sourceEnv };
    const worker = startProcess(node, [...childImports, "--import", "tsx", "src/server/worker.ts"], { ...app, env: runtimeEnv, desktopService: !!desktop });
    children.push(worker);
    const serviceEnv = desktop ? {
      ...runtimeEnv, GROWTH_DESKTOP_PROFILE: desktop.profile, GROWTH_DESKTOP_TOKEN: desktop.token,
    } : appEnv;
    if (browser) {
      serviceEnv.GROWTH_DESKTOP_BROWSER = "true";
      serviceEnv.GROWTH_DESKTOP_BROWSER_DIGEST = createHash("sha256").update(browser).digest("hex");
      serviceEnv.GROWTH_DESKTOP_BROWSER_EXPIRES = String(Date.now() + 10 * 60 * 1000);
    }
    const web = startProcess(node, [...childImports, next, "start", "--hostname", "127.0.0.1", "--port", String(webPort)], {
      ...app, env: serviceEnv, desktopService: !!desktop,
    });
    children.push(web);
    const serviceExit = Promise.race([
      worker.result.then(() => "Analysearbejderen"),
      web.result.then(() => "Webappen"),
    ]);
    const stopped = signal.aborted ? Promise.resolve(null) :
      new Promise((done) => signal.addEventListener("abort", () => done(null), { once: true }));
    const readinessOptions = { mode, profile: desktop?.profile, token: desktop?.token, workerStartedAt };
    const ready = (async () => {
      for (let attempt = 0; attempt < 90 && !signal.aborted; attempt++) {
        if (await runningDemo(base, instance, readinessOptions) === "ready") return null;
        await delay(1000, undefined, { signal }).catch(() => {});
      }
      return "Opstarten";
    })();
    const startupError = await Promise.race([ready, serviceExit, stopped]);
    if (signal.aborted) return;
    if (startupError) throw new Error(startupError + " stoppede, før programmet var klar.");
    await writeFile(runtimeFile, JSON.stringify({ webPort }), { mode: 0o600 });
    show(overview(base));
    const exit = await Promise.race([serviceExit, stopped]);
    if (exit && !signal.aborted) throw new Error(exit + " stoppede. Start programmet igen for at fortsætte.");
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    stop();
    try {
      await Promise.allSettled(children.map((child) => desktop ? stopDesktopChild(child) : child.result));
      if (database) {
        await run(database.pgctl, ["-D", data, "-m", "fast", "-w", "-t", "15", "stop"], {
          cwd: root, env: database.env, capture: true, allowFailure: true,
        }).catch(() => {});
      }
      await rm(runtimeFile, { force: true }).catch(() => {});
    } finally {
      runtimeLock?.close();
      launcher.close();
      stopSignal?.removeEventListener("abort", stop);
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
}

function openWindowsDemo(url) {
  console.log("\nDemo version " + demoVersion + " er klar. Åbn " + url + "\nLad dette vindue være åbent, mens du bruger demoen. Stop med Ctrl+C.");
  openWindowsBrowser(url, () => console.log("Kopiér adressen ovenfor ind i din browser."));
}

function openWindowsWorkspace(url, code) {
  const address = new URL(url);
  const start = new URL("/auth/desktop-browser", address.origin);
  start.hash = code;
  console.log("\nDit lokale arbejdsrum er klar. Lad startvinduet være åbent. Stop med Ctrl+C.");
  openWindowsBrowser(start.href, () => console.log("Windows kunne ikke åbne standardbrowseren. Stop med Ctrl+C, og prøv startfilen igen."));
}

function openWindowsBrowser(url, onError) {
  const open = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
    stdio: "ignore", detached: true, windowsHide: true,
  });
  open.once("error", onError);
  open.once("exit", code => { if (code !== 0) onError(); });
  open.unref();
}

if (import.meta.main) {
  const installed = process.argv[2] === "--desktop";
  const workspace = process.argv[2] === "--workspace";
  if (!windows || process.arch !== "x64") {
    console.error((installed ? "GROWTH_DESKTOP_ERROR " : "") + "Programmet kræver 64-bit Windows med Intel- eller AMD-processor.");
    process.exitCode = 1;
  } else {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    let input;
    try {
      const desktop = installed ? desktopOptions(process.env) : workspace ? browserWorkspaceOptions(process.env) : undefined;
      clearDesktopEnvironment(process.env);
      if (installed) input = monitorDesktopInput(process.stdin);
      const directory = desktop?.directory ?? join(root, "work", "windows-demo");
      const runtimeDirectory = workspace
        ? join(process.env.LOCALAPPDATA, "IntelligenceGrowth", "Runtime", workspaceToolsetVersion)
        : installed ? join(root, "work", "desktop-runtime") : undefined;
      await runNativeDemo({
        root, directory, compile: true, desktop, runtimeDirectory, stopSignal: input?.signal,
        prepare: (signal) => prepareWindows(root, runtimeDirectory ?? directory, signal, !!desktop,
          workspace ? browserWorkspaceEnvironment(process.env) : process.env),
        show: installed ? (url) => console.log("GROWTH_DESKTOP_READY " + url)
          : workspace ? (url) => openWindowsWorkspace(url, desktop.browserCode) : openWindowsDemo,
      });
    } catch (error) {
      if (!input?.signal.aborted) {
        if (installed) console.error("GROWTH_DESKTOP_ERROR " + error.message);
        else if (workspace) {
          console.error("\nArbejdsrummet kunne ikke starte. " + error.message);
          console.error("Hvis fejlen gælder PostgreSQL, ligger loggen i %LOCALAPPDATA%\\IntelligenceGrowth\\Data\\Workspace\\postgres.log.");
        } else {
          console.error("\nDemoen kunne ikke starte. " + error.message);
          console.error("Hvis fejlen gælder PostgreSQL, ligger loggen i work\\windows-demo\\postgres.log.");
        }
        process.exitCode = 1;
      }
    } finally {
      input?.close();
    }
  }
}
