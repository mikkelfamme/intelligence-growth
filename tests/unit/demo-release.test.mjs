import { afterEach, describe, expect, it, vi } from "vitest";
import { demoVersion, runningDemo } from "../../scripts/demo-release.mjs";

const base = "http://127.0.0.1:3000";
const instance = "this-installation";
const ready = { appVersion: demoVersion, demoInstance: instance, worker: "working", migration: "0002_web_campaigns.sql" };

function respond(data, data_mode = "demo") {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data, meta: { data_mode } }));
}

afterEach(() => vi.restoreAllMocks());

describe("demo launcher readiness", () => {
  it("waits for the installed release, schema and worker", async () => {
    respond(ready);
    await expect(runningDemo(base, instance)).resolves.toBe("ready");
  });

  it("recognises an old demo even when the worker and database report ready", async () => {
    respond({ worker: "working", migration: "0001_initial.sql" });
    await expect(runningDemo(base, instance)).resolves.toBe("different-version");
  });

  it("does not reopen another folder's demo even when the version matches", async () => {
    respond({ ...ready, demoInstance: "a-second-installation" });
    await expect(runningDemo(base, instance)).resolves.toBe("different-installation");
  });

  it("does not report ready while the worker is starting", async () => {
    respond({ ...ready, worker: "offline" });
    await expect(runningDemo(base, instance)).resolves.toBe("starting");
  });

  it("does not mistake production for a local demo", async () => {
    respond(ready, "production");
    await expect(runningDemo(base, instance)).resolves.toBe("unavailable");
  });

  it("checks the installed profile with its private cookie and a fresh worker heartbeat", async () => {
    const token = "a".repeat(43);
    const workerStartedAt = Date.parse("2026-11-26T12:00:00.000Z");
    const options = { profile: "workspace", mode: "development", token, workerStartedAt };
    respond({ ...ready, desktopProfile: "workspace", workerHeartbeat: "2026-11-26T12:00:00.100Z" }, "development");
    await expect(runningDemo(base, instance, options)).resolves.toBe("ready");
    expect(globalThis.fetch).toHaveBeenCalledWith(base + "/api/v1/system", expect.objectContaining({
      headers: { Cookie: "growth-desktop=" + token }, redirect: "error",
    }));

    respond({ ...ready, desktopProfile: "demo", workerHeartbeat: "2026-11-26T12:00:00.100Z" }, "development");
    await expect(runningDemo(base, instance, options)).resolves.toBe("different-installation");

    respond({ ...ready, desktopProfile: "workspace", workerHeartbeat: "2026-11-26T11:59:59.999Z" }, "development");
    await expect(runningDemo(base, instance, options)).resolves.toBe("starting");
  });
});
