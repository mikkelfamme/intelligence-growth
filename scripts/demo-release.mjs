import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import manifest from "../package.json" with { type: "json" };

export const demoVersion = manifest.version;

export function demoInstance(directory, ...database) {
  const path = realpathSync(directory);
  const location = process.platform === "win32" ? path.toLowerCase() : path;
  return createHash("sha256").update(JSON.stringify([location, ...database])).digest("hex");
}

export async function runningDemo(base, instance, { mode = "demo", profile, token, workerStartedAt } = {}) {
  try {
    const headers = token ? { Cookie: "growth-desktop=" + token } : undefined;
    const response = await fetch(base + "/api/v1/system", {
      cache: "no-store", redirect: "error", headers, signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return "unavailable";
    const result = await response.json();
    if (result.meta?.data_mode !== mode) return "unavailable";
    if (result.data?.appVersion !== demoVersion) return "different-version";
    if (result.data?.demoInstance !== instance || (profile && result.data?.desktopProfile !== profile)) {
      return "different-installation";
    }
    if (workerStartedAt !== undefined && !(Date.parse(result.data?.workerHeartbeat) >= workerStartedAt)) {
      return "starting";
    }
    return result.data.worker === "working" && result.data.migration ? "ready" : "starting";
  } catch {
    return "unavailable";
  }
}

if (import.meta.main) {
  const [command, arg, ...details] = process.argv.slice(2);
  if (command === "version") console.log(demoVersion);
  else if (command === "instance") console.log(demoInstance(arg, ...details));
  else if (command === "ready" && details.length === 1) {
    process.exitCode = await runningDemo("http://127.0.0.1:" + arg, details[0]) === "ready" ? 0 : 1;
  } else process.exitCode = 2;
}
