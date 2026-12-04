export interface ChangedFile { filename: string; status?: string; patch?: string | null; changes?: number }
export interface HandWritten { paths: string[]; marker: string }
export interface PatchRecord { kind: string; line: number | null; text: string }
export interface ReviewedFile { file: string; records: PatchRecord[]; source?: string; sourceStartLine?: number }
export interface ChunkUnit { file: string; added_lines: (number | null)[]; patch: string; source?: string | undefined }
export const MAX_FILE_BYTES = 128 * 1024;
export const MAX_PATCH_CHARS = 80_000;
export const MAX_CHANGED_LINES = 2000;
import { matchesGlob } from "node:path";

const inGlobs = (path: string, globs: string[] = []) => globs.some((glob) => matchesGlob(path, glob));

/** `options.skipPaths` are the repository's own globs for files that are never reviewed (generated code, snapshots). */
export function skipFile(file: ChangedFile, { skipPaths = [] }: { skipPaths?: string[] } = {}) {
  const path = file.filename;
  if (file.status === "removed") return "deleted file";
  if (/(^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb)$|\.lock$/.test(path)) return "lockfile";
  if (/(?:\.generated\.|\.min\.[cm]?js$|\.map$)/.test(path)) return "generated file";
  if (inGlobs(path, skipPaths)) return "skipped by the repository config";
  if (!file.patch) return "no text patch (binary or unavailable)";
  if (file.patch.length > MAX_PATCH_CHARS || file.changes! > MAX_CHANGED_LINES) return "very large diff";
  if (file.patch.split("\n").some((line) => line.length > 6000)) return "very large diff line";
  return null;
}

/**
 * A file whose top half is generated and whose bottom half is written by hand, below a marker line. Only the hand-written
 * half is reviewed. `handWritten` is the config's `{ paths, marker }`, or null.
 */
export const isSplitFile = (path: string, handWritten: HandWritten | null) => Boolean(handWritten && inGlobs(path, handWritten.paths));

export function handWrittenStart(source: string, marker: string|RegExp) {
  const pattern = new RegExp(marker);
  const index = source.split(/\r?\n/).findIndex((line: string) => pattern.test(line));
  return index < 0 ? null : index + 1;
}

export function generatedSource(source: string) {
  return /(?:@generated|auto-generated|automatically generated|do not edit)/i.test(source.split(/\r?\n/).slice(0, 5).join("\n"));
}

// Hunk counts stop a malformed or truncated patch from granting comments on invented lines.
export function parsePatch(patch: string) {
  const records = [];
  let oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0, active = false;
  for (const line of String(patch).split(/\r?\n/)) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      if (active && (oldLeft || newLeft)) throw new Error("incomplete diff hunk");
      [oldLine, newLine] = [Number(hunk[1]), Number(hunk[3])];
      [oldLeft, newLeft] = [Number(hunk[2] ?? 1), Number(hunk[4] ?? 1)];
      active = true;
      continue;
    }
    if (!active || line.startsWith("\\ No newline at end of file")) continue;
    if (!oldLeft && !newLeft && line === "") continue;
    const kind = line[0]!;
    if (![" ", "+", "-"].includes(kind)) throw new Error("invalid diff line");
    const oldCount = kind === "+" ? 0 : 1;
    const newCount = kind === "-" ? 0 : 1;
    if (oldLeft < oldCount || newLeft < newCount) throw new Error("diff hunk exceeds its counts");
    records.push({ kind, line: newCount ? newLine : null, text: line.slice(1) });
    oldLine += oldCount;
    newLine += newCount;
    oldLeft -= oldCount;
    newLeft -= newCount;
  }
  if (!active || oldLeft || newLeft) throw new Error("missing or incomplete diff hunk");
  return records;
}

export function reviewFile(file: ChangedFile, source: string, { skipPaths = [], handWritten = null }: { skipPaths?: string[]; handWritten?: HandWritten | null } = {}) {
  let reason = skipFile(file, { skipPaths });
  if (!reason && Buffer.byteLength(source, "utf8") > MAX_FILE_BYTES) reason = "very large file";
  if (!reason && generatedSource(source)) reason = "generated file header";
  if (reason) return { reason };
  let records;
  try { records = parsePatch(file.patch!); } catch { return { reason: "incomplete or malformed patch" }; }
  const start = isSplitFile(file.filename, handWritten) ? handWrittenStart(source, handWritten!.marker) : null;
  if (start !== null) records = records.filter((r) => r.line !== null && r.line > start);
  const added = new Set(records.filter((r) => r.kind === "+").map((r) => r.line));
  if (!added.size) return { reason: start !== null ? "generated half only" : "no added lines" };
  return { file: file.filename, records, added, source: start !== null ? source.split(/\r?\n/).slice(start).join("\n") : source,
    sourceStartLine: start === null ? 1 : start + 1,
    note: start !== null ? "generated half omitted" : null };
}

// JSON size is bounded using the gateway's conservative three characters per token estimate.
export function chunkFiles(files: ReviewedFile[], maxChars: number) {
  if (maxChars < 2000) throw new Error("chunk budget is too small");
  const chunks = [];
  let chunk: ChunkUnit[] = [];
  const size = (value: unknown) => JSON.stringify(value).length;
  function add(unit: ChunkUnit) {
    if (size([...chunk, unit]) > maxChars && chunk.length) { chunks.push(chunk); chunk = []; }
    chunk.push(unit);
  }
  for (const file of files) {
    let unit: ChunkUnit = { file: file.file, added_lines: [], patch: "" };
    const flush = () => { if (unit.added_lines.length) add(unit); };
    for (const record of file.records) {
      const line = `${record.kind}${record.line ?? "old"} ${record.text}\n`;
      const next = { ...unit, patch: unit.patch + line,
        added_lines: record.kind === "+" ? [...unit.added_lines, record.line] : unit.added_lines };
      if (size([next]) > maxChars) {
        flush();
        unit = { file: file.file, added_lines: record.kind === "+" ? [record.line] : [], patch: line };
        if (size([unit]) > maxChars) throw new Error(`diff line too large in ${file.file}`);
      } else unit = next;
    }
    if (unit.added_lines.length) {
      const withSource = { ...unit, source: file.source };
      if (size([withSource]) <= maxChars / 2) unit = withSource;
      flush();
    }
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}
