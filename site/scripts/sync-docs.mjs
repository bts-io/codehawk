import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { pages } from "./docs-map.mjs";

const sourceDir = fileURLToPath(new URL("../../docs/", import.meta.url));
const outputDir = fileURLToPath(new URL("../src/content/docs/docs/", import.meta.url));
const promiseByFile = new Map();
const sources = new Set();

for (const { slug, source, description } of pages) {
  if (!/^docs(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/.test(slug)) throw new Error(`Invalid documentation route: ${slug}`);
  if (!/^[\w-]+\.md$/.test(source)) throw new Error(`Invalid documentation source: ${source}`);
  const target = join(outputDir, slug.slice("docs".length + 1), "index.md");
  if (promiseByFile.has(target)) throw new Error(`Duplicate documentation route: /${slug}/`);
  if (sources.has(source)) throw new Error(`Documentation source is mapped more than once: ${source}`);
  sources.add(source);
  const raw = await readFile(join(sourceDir, source));
  const heading = /^# ([^\r\n]+)(\r?\n)/.exec(raw.toString("utf8"));
  if (!heading?.[1].trim()) throw new Error(`${source} must begin with a first-level heading`);
  const [, title, newline] = heading;
  const body = raw.subarray(Buffer.byteLength(heading[0]));
  const frontmatter = Buffer.from([
    "---",
    `title: ${JSON.stringify(title.trim())}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
  ].join(newline));
  promiseByFile.set(target, Buffer.concat([frontmatter, body]));
}

if (!process.argv.includes("--check")) {
  // This directory contains only generated routes. Remove stale routes when a slug changes.
  await rm(outputDir, { recursive: true, force: true });
  for (const [target, contents] of promiseByFile) {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
}

async function verifyDirectory(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await verifyDirectory(path);
      continue;
    }
    const expected = promiseByFile.get(path);
    if (!entry.isFile() || !expected || !(await readFile(path)).equals(expected)) {
      throw new Error(`Generated ${relative(outputDir, path)} differs from the canonical docs; run bun run sync:docs`);
    }
    promiseByFile.delete(path);
  }
}

await verifyDirectory(outputDir);
if (promiseByFile.size) throw new Error(`Missing generated docs: ${[...promiseByFile.keys()].map((path) => relative(outputDir, path)).join(", ")}`);
console.log(`Verified ${pages.length} generated documentation pages.`);
