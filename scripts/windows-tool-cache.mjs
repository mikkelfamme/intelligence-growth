import { createHash } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const marker = "archive.sha256";

export async function fileDigest(filename) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

async function removeTemporary(path, recursive = false) {
  await rm(path, { force: true, recursive, maxRetries: 4, retryDelay: 180 }).catch(() => {});
}

export async function installArchive({ root, tools, name, archive, requiredPaths, archiveRoot, entries = [], env, signal, execute }) {
  // The launcher holds the runtime lock throughout preparation.
  const cache = join(tools, name);
  const runtimeIn = attempt => archiveRoot ? join(attempt, "files", archiveRoot) : join(attempt, "files");
  const hasFiles = runtime => requiredPaths.every(path => lstatSync(join(runtime, path), { throwIfNoEntry: false })?.isFile());
  await mkdir(cache, { recursive: true });
  for (const entry of await readdir(cache, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^a-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const attempt = join(cache, entry.name);
    const fingerprint = await readFile(join(attempt, marker), "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const runtime = runtimeIn(attempt);
    if (fingerprint.trim() === archive.sha256 && hasFiles(runtime)) {
      await removeTemporary(join(attempt, "package.download"));
      return runtime;
    }
    await removeTemporary(attempt, true);
  }

  signal?.throwIfAborted();
  const attempt = await mkdtemp(join(cache, "a-"));
  const download = join(attempt, "package.download");
  let installed = false;
  try {
    console.log("Henter og klargør " + name + " i den lokale værktøjsmappe …");
    await execute("curl.exe", [
      "--fail", "--location", "--proto", "=https", "--tlsv1.2", "--retry", "2", "--connect-timeout", "20",
      "--output", download, archive.url,
    ], { cwd: root, env, signal, stage: "Download af " + name });
    if (await fileDigest(download) !== archive.sha256) throw new Error("Checksum for " + name + " stemmer ikke.");

    const files = join(attempt, "files");
    await mkdir(files);
    await execute("tar.exe", ["-xf", download, "-C", files, ...entries], { cwd: root, env, signal, stage: "Udpakning af " + name });
    const runtime = runtimeIn(attempt);
    if (!hasFiles(runtime)) throw new Error("Arkivet til " + name + " mangler programfiler.");
    signal?.throwIfAborted();
    // Det kontrollerede arkiv bliver liggende i sin udpakkede mappe.
    await writeFile(join(attempt, marker), archive.sha256 + "\n", { flag: "wx", mode: 0o600 });
    installed = true;
    return runtime;
  } finally {
    await removeTemporary(installed ? download : attempt, !installed);
  }
}
