import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installArchive } from "../../scripts/windows-tool-cache.mjs";

const folders = [];
const download = "Verified tool archive fixture";
const sha256 = createHash("sha256").update(download).digest("hex");

afterEach(async () => {
  await Promise.all(folders.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "growth-windows-tool-"));
  folders.push(root);
  const tools = join(root, "Tools & versions!");
  const name = "pnpm-cli-11.25.0";
  const archive = { url: "https://registry.npmjs.org/pnpm/-/pnpm-11.25.0.tgz", sha256 };
  const requiredPaths = [join("bin", "pnpm.cjs"), "package.json"];
  const cache = join(tools, name);
  const state = { bytes: download, failExtraction: false, unpacked: "" };
  const execute = vi.fn(async (program, args) => {
    if (program === "curl.exe") {
      await writeFile(args[args.indexOf("--output") + 1], state.bytes);
      return;
    }
    expect(program).toBe("tar.exe");
    state.unpacked = join(args[args.indexOf("-C") + 1], "package");
    await mkdir(join(state.unpacked, "bin"), { recursive: true });
    await writeFile(join(state.unpacked, "bin", "pnpm.cjs"), "fixture");
    if (state.failExtraction) throw new Error("Udpakningen blev afbrudt");
    await writeFile(join(state.unpacked, "package.json"), '{"version":"11.25.0"}');
  });
  return { root, tools, name, archive, requiredPaths, archiveRoot: "package", execute, state, cache };
}

describe("verified Windows tool cache", () => {
  it("runs the installed tool from the extraction path and reuses it on restart", async () => {
    const options = await fixture();
    const first = await installArchive(options);
    expect(first).toBe(options.state.unpacked);
    expect(await readFile(join(first, "bin", "pnpm.cjs"), "utf8")).toBe("fixture");
    expect(options.execute).toHaveBeenCalledTimes(2);
    const attempt = dirname(dirname(first));
    expect(await readdir(attempt)).toEqual(["archive.sha256", "files"]);
    expect(await installArchive(options)).toBe(first);
    expect(options.execute).toHaveBeenCalledTimes(2);
  });

  it("ignores an older incomplete installation and retries an interrupted extraction", async () => {
    const options = await fixture();
    await mkdir(join(options.cache, "bin"), { recursive: true });
    await writeFile(join(options.cache, "bin", "pnpm.cjs"), "legacy incomplete file");
    options.state.failExtraction = true;
    await expect(installArchive(options)).rejects.toThrow("Udpakningen blev afbrudt");
    expect(await readdir(options.cache)).toEqual(["bin"]);
    options.state.failExtraction = false;
    const result = await installArchive(options);
    expect(result).not.toBe(options.cache);
    expect(await readFile(join(options.cache, "bin", "pnpm.cjs"), "utf8")).toBe("legacy incomplete file");
  });

  it("rejects an archive with the wrong checksum before unpacking", async () => {
    const options = await fixture();
    options.state.bytes = "corrupt transfer";
    await expect(installArchive(options)).rejects.toThrow("Checksum for pnpm-cli-11.25.0 stemmer ikke");
    expect(options.execute).toHaveBeenCalledTimes(1);
    expect(await readdir(options.cache)).toEqual([]);
  });

  it("rebuilds an installation that has lost a required file", async () => {
    const options = await fixture();
    const first = await installArchive(options);
    await rm(join(first, "package.json"));
    const second = await installArchive(options);
    expect(second).not.toBe(first);
    expect(await readFile(join(second, "package.json"), "utf8")).toBe('{"version":"11.25.0"}');
    expect(options.execute).toHaveBeenCalledTimes(4);
  });
});
