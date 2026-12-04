declare const Bun: { build(options: unknown): Promise<{ success: boolean; logs: unknown[] }> };

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ENTRIES = ["fix-issues", "fix-request", "flows", "flows-browser-worker", "pr-review", "weekly", "token", "settings-command"] as const;
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(packageDir, "dist");

async function files(dir: string, prefix = ""): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const names = await Promise.all(entries.map(async (entry) => entry.isDirectory()
      ? files(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));
    return names.flat().sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  let check = false;
  let requested: string | undefined;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--check") check = true;
    else if (arg === "--outdir" && args[0] && !args[0].startsWith("--")) requested = resolve(args.shift()!);
    else throw new Error(`Unknown or incomplete build argument ${arg}`);
  }
  if (check && requested) throw new Error("Use --check or --outdir");
  const outdir = check ? await mkdtemp(join(tmpdir(), "codehawk-dist-")) : requested ?? dist;
  try {
    if (!check && !requested) await rm(dist, { recursive: true, force: true });
    const result = await Bun.build({
      entrypoints: ENTRIES.map((name) => `${packageDir}/src/entries/${name}.ts`),
      outdir,
      root: `${packageDir}/src`,
      target: "node",
      format: "esm",
      splitting: false,
      minify: false,
      sourcemap: "none",
      packages: "bundle",
      naming: "[name].mjs",
    });
    if (!result.success) {
      for (const log of result.logs) console.error(log);
      process.exitCode = 1;
      return;
    }
    if (!check) return;
    const expected = await files(outdir);
    const committed = await files(dist);
    let different = false;
    for (const name of expected) {
      if (!committed.includes(name)) { console.error(`dist: missing ${name}`); different = true; }
      else if (!(await readFile(join(outdir, name))).equals(await readFile(join(dist, name)))) {
        console.error(`dist: differing ${name}`);
        different = true;
      }
    }
    for (const name of committed) if (!expected.includes(name)) { console.error(`dist: extra ${name}`); different = true; }
    if (different) process.exitCode = 1;
    else console.log("dist matches a fresh build");
  } finally {
    if (check) await rm(outdir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => { console.error((error as Error).message); process.exitCode = 1; });
