import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireLauncher, browserWorkspaceEnvironment, browserWorkspaceOptions, desktopOptions, importPortableStore, monitorDesktopInput, workspaceReadSourceEnvironment,
} from "../../scripts/desktop-runtime.mjs";
import { desktopChildImportUrl } from "../../scripts/open-demo-windows.mjs";

const folders = [];
async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), "desktop-import-test-"));
  folders.push(folder);
  const importRoot = join(folder, "Gammel demo");
  const source = join(importRoot, "work", "windows-demo");
  const directory = join(folder, "Ny demoprofil");
  const data = join(source, "postgres-data");
  await mkdir(directory);
  await mkdir(join(data, "global"), { recursive: true });
  await mkdir(join(source, "artifacts"));
  await writeFile(join(data, "PG_VERSION"), "18\n");
  await writeFile(join(data, "global", "pg_control"), "unit fixture");
  const key = Buffer.alloc(32, 42).toString("base64");
  await writeFile(join(source, "database-settings.json"), JSON.stringify({
    password: "a".repeat(48), port: 55432, appKey: key, backupKey: key, identityKey: key,
  }));
  await writeFile(join(source, "artifacts", "example.json"), "saved analysis");
  await writeFile(join(source, "runtime.json"), "old transient web port");
  return { folder, importRoot, directory, source, data };
}

afterEach(async () => {
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })));
});

describe("Windows desktop launcher", () => {
  it("selects the real local workspace, keeps independent credentials and filters inherited provider access", () => {
    const directory = join(tmpdir(), "Windows Data");
    const workspace = browserWorkspaceOptions({ LOCALAPPDATA: directory, GROWTH_DESKTOP_PROFILE: "demo" });
    expect(workspace.directory).toBe(join(directory, "IntelligenceGrowth", "Data", "Workspace"));
    expect(workspace.profile).toBe("workspace");
    expect(workspace.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(workspace.browserCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(workspace.browserCode).not.toBe(workspace.token);
    expect(() => browserWorkspaceOptions({ LOCALAPPDATA: "relative" })).toThrow(/lokale datamappe/);
    expect(browserWorkspaceEnvironment({
      LocalAppData: directory, Path: "portable", NODE_OPTIONS: "inherited", APP_MODE: "demo",
      GOOGLE_ADS_REFRESH_TOKEN: "inherited", BIGQUERY_USE_ADC: "true", META_ACCESS_TOKEN: "inherited",
      LIVE_EXTERNAL_ACTIONS: "true", GROWTH_DESKTOP_BROWSER_DIGEST: "inherited",
    })).toEqual({ LOCALAPPDATA: directory, PATH: "portable" });
  });

  it("requires an absolute profile path and a private token", () => {
    const env = {
      GROWTH_DESKTOP_DIRECTORY: join(tmpdir(), "Data"),
      GROWTH_DESKTOP_PROFILE: "workspace", GROWTH_DESKTOP_TOKEN: "a".repeat(43),
    };
    expect(desktopOptions(env)).toMatchObject({ profile: "workspace", directory: env.GROWTH_DESKTOP_DIRECTORY });
    expect(() => desktopOptions({ ...env, GROWTH_DESKTOP_DIRECTORY: "relative" })).toThrow(/genvejen/);
    expect(() => desktopOptions({ ...env, GROWTH_DESKTOP_TOKEN: "missing" })).toThrow(/genvejen/);
    expect(() => desktopOptions({ ...env, GROWTH_DESKTOP_IMPORT_ROOT: tmpdir() })).toThrow(/demoprofilen/);
  });

  it("accepts only local reporting settings from the workspace's own private file", async () => {
    const { directory } = await fixture();
    await expect(workspaceReadSourceEnvironment(directory)).resolves.toEqual({ GROWTH_WORKSPACE_LIVE_SOURCES: "true" });
    await writeFile(join(directory, "Live-Connections.env"), [
      "OPENAI_ADS_API_KEY=fixture-read-key", "MICROSOFT_ADS_ACCOUNT_ID=128", "GA4_USE_ADC=true",
      "LIVE_EXTERNAL_ACTIONS=true", "NODE_OPTIONS=--inspect", "GOOGLE_APPLICATION_CREDENTIALS=unrelated.json",
      'DATABASE_URL="invalid"', "GROWTH_WORKSPACE_LIVE_SOURCES=false", "KLAVIYO_WRITE_API_KEY=fixture-write-key",
    ].join("\n"));
    await expect(workspaceReadSourceEnvironment(directory)).resolves.toEqual({
      GROWTH_WORKSPACE_LIVE_SOURCES: "true", OPENAI_ADS_API_KEY: "fixture-read-key", MICROSOFT_ADS_ACCOUNT_ID: "128", GA4_USE_ADC: "true",
    });
  });

  it("stops on the private command or end of input", async () => {
    for (const useCommand of [true, false]) {
      const pipe = new PassThrough();
      const input = monitorDesktopInput(pipe);
      const stopped = once(input.signal, "abort");
      pipe.write("IGNORED\n");
      expect(input.signal.aborted).toBe(false);
      if (useCommand) pipe.write("STOP\r\n");
      else pipe.end();
      await stopped;
      input.close();
    }
  });

  it("gives managed children an orderly stop on the platforms supported by Node", async () => {
    expect(new URL(desktopChildImportUrl).protocol).toBe("file:");
    const child = spawn(process.execPath, [
      "--import", desktopChildImportUrl,
      "--eval", "process.on('SIGTERM',()=>{clearInterval(timer);process.send('flushed');});const timer=setInterval(()=>{},1000);process.send('started');",
    ], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const closed = once(child, "close");
    try {
      const [started] = await once(child, "message");
      expect(started).toBe("started");
      const flushed = once(child, "message");
      child.send("STOP");
      expect((await flushed)[0]).toBe("flushed");
      await expect(closed).resolves.toEqual([0, null]);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });

  it("imports keys and records offline and retries the same committed copy without overwriting work", async () => {
    const { importRoot, directory, source } = await fixture();
    const checkOffline = vi.fn(async () => {});
    const options = { importRoot, directory, signal: new AbortController().signal, checkOffline };
    await importPortableStore(options);
    const store = join(directory, "store");
    expect(await readFile(join(store, "database-settings.json"))).toEqual(await readFile(join(source, "database-settings.json")));
    expect(await readFile(join(store, "postgres-data", "PG_VERSION"), "utf8")).toEqual("18\n");
    expect(await readFile(join(store, "artifacts", "example.json"), "utf8")).toEqual("saved analysis");
    expect(await readdir(store)).not.toContain("runtime.json");
    expect(checkOffline).toHaveBeenCalledTimes(2);
    await writeFile(join(store, "artifacts", "example.json"), "new analysis");
    await importPortableStore({ ...options, importRoot: source });
    expect(await readFile(join(store, "artifacts", "example.json"), "utf8")).toEqual("new analysis");
  });

  it("refuses to import if the old launcher is active, the database is open or the new profile has data", async () => {
    const { directory, source, data } = await fixture();
    const options = { importRoot: source, directory, signal: new AbortController().signal, checkOffline: async () => {} };
    const lock = await acquireLauncher(source);
    try {
      await expect(importPortableStore(options)).rejects.toThrow(/gamle demo kører/);
    } finally {
      lock.close();
    }
    await writeFile(join(data, "postmaster.pid"), "123\n");
    await expect(importPortableStore(options)).rejects.toThrow(/gamle database er åben/);
    await rm(join(data, "postmaster.pid"));
    await mkdir(join(directory, "store"));
    await writeFile(join(directory, "store", "personal.txt"), "existing work");
    await expect(importPortableStore(options)).rejects.toThrow(/findes allerede data/);
    expect(await readFile(join(directory, "store", "personal.txt"), "utf8")).toEqual("existing work");
  });

  it.skipIf(process.platform === "win32")("rejects a linked artifact and leaves no partial import", async () => {
    const { directory, source } = await fixture();
    await symlink(join(source, "runtime.json"), join(source, "artifacts", "linked.json"));
    const options = { importRoot: source, directory, signal: new AbortController().signal, checkOffline: async () => {} };
    await expect(importPortableStore(options)).rejects.toThrow(/genvej/);
    expect(await readdir(directory)).toEqual([]);
  });
});
