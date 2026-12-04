import { FindingSchema, FindingsResponseSchema, parseFindingResponse, normalisePath, } from "./schemas/findings.ts";
import { problemsFrom } from "@codehawk/shared";
export { normalisePath, SEVERITIES, KINDS } from "./schemas/findings.ts";
export interface Finding { title: string; severity: string; kind: string; file: string; line: number; failing_case: string; evidence: string; rule?: string | undefined; related_evidence?: { repository: string; file: string; line: number; sha?: string }; suggestion?: { start_line: number; end_line: number; code: string } }
export type FindingResult = { finding: Finding; problems?: never } | { finding?: never; problems: string[] };
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";





const oneLine = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim();

/**
 * One finding from model JSON, checked against the shape. Returns `{ finding }` or `{ problems }`. A line given only as
 * a path suffix is taken from there.
 */
export function toFinding(raw: unknown): FindingResult {
  const result = FindingSchema.safeParse(raw);
  return result.success ? { finding: result.data } : { problems: problemsFrom(result) };
}

/**
 * Model JSON (a string or an already parsed value) into findings. Accepts `{ "findings": [...] }` or a bare array.
 * Every entry that does not fit the shape is returned in `rejected` with its index and reasons, never silently dropped.
 */
export function parseFindings(input: unknown) {
  return parseFindingResponse(input);
}

/** The problems with a parsed answer, for `completeJson`'s `validate`. Empty when every finding fits. */
export function findingProblems(value: unknown) {
  return problemsFrom(FindingsResponseSchema.safeParse(value));
}

const normaliseTitle = (title: unknown) =>
  oneLine(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Stable across runs and line moves: the normalised path and title, not the line or the wording of the case. */
export function fingerprint(finding: Pick<Finding, "file" | "title">) {
  const { path } = normalisePath(finding.file);
  return createHash("sha256").update(`${path.toLowerCase()}\n${normaliseTitle(finding.title)}`).digest("hex").slice(0, 16);
}

/**
 * Whether the finding points at a real place: the file exists at `sha` and has at least `line` lines. `reader.lineCount`
 * returns the file's line count at that commit, or null when the file is not there.
 */
export async function checkLocation(finding: Pick<Finding, "file" | "line">, { sha, reader }: { sha: string; reader: { lineCount(sha: string, path: string): number | null | undefined | Promise<number | null | undefined> } }) {
  const count = await reader.lineCount(sha, finding.file);
  if (count === null || count === undefined) return { ok: false, reason: `${finding.file} does not exist at ${sha.slice(0, 7)}` };
  if (finding.line > count) {
    return { ok: false, reason: `${finding.file} has ${count} lines at ${sha.slice(0, 7)}, so line ${finding.line} is past its end` };
  }
  return { ok: true };
}

/** A reader over the local checkout's git objects, for `checkLocation`. */
export function gitReader(cwd = process.cwd()) {
  return {
    lineCount(sha: string, path: string) {
      let text;
      try {
        text = execFileSync("git", ["cat-file", "blob", `${sha}:${path}`], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
      } catch {
        return null;
      }
      if (text === "") return 0;
      return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    },
  };
}