export interface AreaReader { show(sha: string, path: string): string | null; listFiles(sha: string, paths: string[]): string[]; changedSince(sha: string, paths: string[], days: number): string[]; changedBetween?(from: string, to: string): string[] | null; lastChanged?(sha: string): Map<string, number>; areas(sha: string, dir?: string): string[]; revParse(ref: string): string }
export type AreaContext = ReturnType<typeof buildAreaContext>;
export interface Section { file: string; first: number; last: number; text: string }
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { matchesGlob } from "node:path";

/** The same rough rate the gateway reserves spend at, so a context that fits the budget also fits the cap's estimate. */
export const CHARS_PER_TOKEN = 3;
export const DEFAULT_CONTEXT_TOKENS = 80_000;
const CHANGED_DAYS = 7;

/** ISO 8601 week number (1 to 53) of a date, in UTC. */
export function isoWeek(date = new Date()) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  return Math.ceil((((day as unknown as number) - yearStart) / 86_400_000 + 1) / 7);
}

/** The area to review: the override when one is given, else the rule files in name order rotated by ISO week. */
export function pickArea({ areas, override, date = new Date(), areasDir = ".claude/rules" }: { areas: string[]; override?: string | undefined; date?: Date; areasDir?: string }) {
  const sorted = [...areas].sort();
  if (!sorted.length) throw new Error(`There are no rule files in ${areasDir}`);
  const wanted = String(override ?? "").trim();
  if (wanted) {
    if (!sorted.includes(wanted)) throw new Error(`No rule file ${areasDir}/${wanted}.md (areas: ${sorted.join(", ")})`);
    return wanted;
  }
  return sorted[isoWeek(date) % sorted.length]!;
}

/** The `paths:` list in a rule file's front matter. */
export function rulePaths(ruleText: unknown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(ruleText ?? ""));
  if (!match) return [];
  const paths = [];
  let inPaths = false;
  for (const line of match[1]!.split(/\r?\n/)) {
    if (/^paths:\s*$/.test(line)) inPaths = true;
    else if (inPaths && /^\s+-\s+/.test(line)) paths.push(line.replace(/^\s+-\s+/, "").replace(/^["']|["']$/g, "").trim());
    else if (/^\S/.test(line)) inPaths = false;
  }
  return paths.filter(Boolean);
}

const TEST_FILE = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$/;
const SKIPPED = /\.(png|jpe?g|gif|webp|ico|svg|pdf|woff2?|ttf|lock|snap)$/i;
/** Rows of data, not code: a fault in them is a fault in whatever wrote them, which is reviewed as code. */
const DATA = /\.(csv|tsv|jsonl|ndjson)$/i;

/**
 * The order files are reviewed in:
 * 1. files changed on the branch in the last seven days, newest change first,
 * 2. files the rule's text names by file name,
 * 3. the area's other source files, most recently changed first,
 * 4. the area's test files, most recently changed first.
 */
export function orderFiles({ files, changed, ruleText, lastChanged = new Map() }: { files: string[]; changed: string[]; ruleText: string; lastChanged?: Map<string, number> }) {
  const inArea = new Set(files);
  const rank = new Map<string, [number, number]>();
  changed.filter((f: string) => inArea.has(f)).forEach((f, i) => rank.set(f, [0, i]));
  const named = (f: string) => {
    const base = f.split("/").pop();
    return base && String(ruleText).includes(base);
  };
  for (const f of [...files].sort()) {
    if (rank.has(f)) continue;
    rank.set(f, [named(f) ? 1 : TEST_FILE.test(f) ? 3 : 2, -(lastChanged.get(f) ?? 0)]);
  }
  return [...rank.entries()]
    .sort(([fa, [ga, ia]], [fb, [gb, ib]]) => ga - gb || ia - ib || fa.localeCompare(fb))
    .map(([f]) => f);
}

function numberedLines(text: string) {
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const width = String(lines.length).length;
  return lines.map((line, i) => `${String(i + 1).padStart(width, " ")}  ${line}`);
}

const block = (file: string, label: string, body: string) => `=== ${file} (${label}) ===\n${body}\n=== end of ${file} ===`;

/** A file's text with each line numbered, as the models are asked to cite it. */
export function numbered(file: string, text: string) {
  const lines = numberedLines(text);
  return block(file, `${lines.length} lines`, lines.join("\n"));
}

/** A file whole when it fits, else in sections of at most `maxChars`. Every section keeps the original line numbers. */
export function* numberedSections(file: string, text: string, maxChars: number): Generator<Section> {
  const lines = numberedLines(text);
  const total = lines.length;
  const whole = block(file, `${total} lines`, lines.join("\n"));
  if (whole.length <= maxChars) {
    yield { file, first: 1, last: total, text: whole };
    return;
  }

  const range = (first: number, last: number, body: string) => block(file, `lines ${first}-${last} of ${total}`, body);
  const limit = maxChars - range(total, total, "").length;
  const prefixLength = String(total).length + 2;
  const fragmentLimit = maxChars - block(file, `line ${total} of ${total}, column ${text.length}`, "").length - prefixLength;
  if (limit < prefixLength || fragmentLimit < 2) throw new Error(`Weekly context budget is too small to review ${file}`);

  let first = 1;
  let size = 0;
  for (const [i, line] of lines.entries()) {
    const n = i + 1;
    if (size + (size ? 1 : 0) + line.length > limit && size) {
      yield { file, first, last: n - 1, text: range(first, n - 1, lines.slice(first - 1, i).join("\n")) };
      first = n;
      size = 0;
    }
    if (line.length <= limit) {
      size += (size ? 1 : 0) + line.length;
      continue;
    }
    // A single line can exceed a prompt, for example minified JSON. Keep its line number on each fragment.
    const prefix = line.slice(0, prefixLength);
    const body = line.slice(prefixLength);
    for (let start = 0; start < body.length;) {
      let end = Math.min(start + fragmentLimit, body.length);
      if (body.charCodeAt(end) >= 0xdc00 && body.charCodeAt(end) <= 0xdfff) end--;
      yield { file, first: n, last: n, text: block(file, `line ${n} of ${total}, column ${start + 1}`, prefix + body.slice(start, end)) };
      start = end;
    }
    first = n + 1;
  }
  if (size) yield { file, first, last: total, text: range(first, total, lines.slice(first - 1).join("\n")) };
}

/**
 * The area's rule and which of its files are reviewed. Images, fonts and lock files are skipped, data files (CSV, TSV,
 * JSONL) and the config's `exclude_paths` are left out on purpose. `scope` changes whenever the rule's paths or the
 * exclusions do, so a record of what an earlier run covered is only trusted for the same set of files.
 */
export function areaScope({ area, sha, git, areasDir = ".claude/rules", excludePaths = [] }: { area: string; sha: string; git: Pick<AreaReader, "show">; areasDir?: string; excludePaths?: string[] }) {
  const rulePath = `${areasDir}/${area}.md`;
  const ruleText = git.show(sha, rulePath);
  if (ruleText === null) throw new Error(`${rulePath} does not exist at ${sha.slice(0, 7)}`);
  const paths = rulePaths(ruleText);
  if (!paths.length) throw new Error(`${rulePath} names no paths in its front matter`);
  const scope = createHash("sha256")
    .update(JSON.stringify({ paths, excludePaths, skipped: SKIPPED.source, data: DATA.source }))
    .digest("hex")
    .slice(0, 16);
  return { rulePath, ruleText, paths, excludePaths, scope };
}

/**
 * The area's review batches, all from the same commit. Files in `todo` come first in order of review priority, then
 * the rest (already reviewed and unchanged since) in the same order. Without `todo` every file is still to review. Each
 * batch fits `budgetTokens` with the header (the rules) in front of it.
 */
export function buildAreaContext({ area, sha, git, budgetTokens = DEFAULT_CONTEXT_TOKENS, areasDir = ".claude/rules", projectRulesFile = "", excludePaths = [], todo = null }: { area: string; sha: string; git: AreaReader; budgetTokens?: number; areasDir?: string; projectRulesFile?: string; excludePaths?: string[]; todo?: Set<string> | null }) {
  const { rulePath, ruleText, paths, scope } = areaScope({ area, sha, git, areasDir, excludePaths });
  const claude = projectRulesFile ? git.show(sha, projectRulesFile) ?? "" : "";
  const tracked = git.listFiles(sha, paths).filter((file) => !SKIPPED.test(file));
  const excluded = tracked.filter((file) => DATA.test(file) || inPaths(file, excludePaths));
  const eligible = tracked.filter((file) => !excluded.includes(file));
  const changed = git.changedSince(sha, paths, CHANGED_DAYS);
  const lastChanged = git.lastChanged?.(sha) ?? new Map();
  const header = [
    `Area: ${area}`,
    `Commit: ${sha}`,
    "",
    ...(projectRulesFile ? [`## ${projectRulesFile} (the project's rules)`, "", claude, ""] : []),
    `## ${rulePath} (this area's rules)`,
    "",
    ruleText,
    "",
    "## Files in this batch, with original line numbers",
    "",
    "",
  ].join("\n");
  const budgetChars = budgetTokens * CHARS_PER_TOKEN;
  const available = Math.max(0, budgetChars - header.length);
  const historyRoom = Math.min(8000, Math.floor(available / 20));
  const fileRoom = available - historyRoom;
  const ordered = orderFiles({ files: eligible, changed, ruleText, lastChanged });
  const isTodo = (file: string) => !todo || todo.has(file);
  const files: string[] = [];
  const unreadable: string[] = [];
  const batches: Section[][] = [];
  let sections: Section[] = [];
  let used = 0;
  for (const file of [...ordered.filter(isTodo), ...ordered.filter((file) => !isTodo(file))]) {
    const text = git.show(sha, file);
    if (text?.includes("\u0000")) continue;
    files.push(file);
    if (text === null) {
      unreadable.push(file);
      continue;
    }
    for (const section of numberedSections(file, text, fileRoom)) {
      if (sections.length && used + 2 + section.text.length > fileRoom) {
        batches.push(sections);
        sections = [];
        used = 0;
      }
      used += (sections.length ? 2 : 0) + section.text.length;
      sections.push(section);
    }
  }
  if (sections.length) batches.push(sections);
  return { header, budgetChars, rulePath, ruleText, scope, files, todo: files.filter(isTodo), excluded, unreadable, batches,
    changed: changed.filter((file) => files.includes(file)) };
}

export const inPaths = (file: string, paths: string[]) => paths.some((p: string) => matchesGlob(file, p));

/** Reads the checkout's git objects. Paths are globs, the way the rule files write them, matched here in Node. */
export function gitAreaReader(cwd = process.cwd()) {
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const lines = (text: string) => text.split("\n").filter(Boolean);
  return {
    show(sha: string, path: string) {
      try {
        return git(["cat-file", "blob", `${sha}:${path}`]);
      } catch {
        return null;
      }
    },
    listFiles(sha: string, paths: string[]) {
      return git(["ls-tree", "-r", "-z", "--name-only", sha]).split("\0").filter((f) => f && inPaths(f, paths));
    },
    /** The paths that differ between two commits, renames as a delete and an add, or null when `from` is unknown. */
    changedBetween(from: string, to: string) {
      try {
        return git(["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);
      } catch {
        return null;
      }
    },
    changedSince(sha: string, paths: string[], days: number) {
      const out = lines(git(["log", `--since=${days} days ago`, "--name-only", "--format=", sha]));
      return [...new Set(out)].filter((f) => inPaths(f, paths));
    },
    /** Each file's newest commit time in seconds, read in one pass over the history. */
    lastChanged(sha: string) {
      const times = new Map();
      let time = 0;
      for (const line of lines(git(["log", "--name-only", "--format=@%ct", sha]))) {
        if (line.startsWith("@")) time = Number(line.slice(1));
        else if (!times.has(line)) times.set(line, time);
      }
      return times;
    },
    revParse(ref: string) {
      return git(["rev-parse", ref]).trim();
    },
    areas(sha: string, dir = ".claude/rules") {
      return lines(git(["ls-tree", "--name-only", sha, `${dir}/`]))
        .filter((f: string) => f.endsWith(".md"))
        .map((f: string) => f.split("/").pop()!.replace(/\.md$/, ""));
    },
  };
}
