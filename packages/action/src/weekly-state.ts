import { gunzipSync, gzipSync } from "node:zlib";
import type { AreaReader } from "./weekly-context.ts";

/**
 * What a weekly run hands the next run of the same area, hidden in its summary issue: the commit it reviewed, the scope
 * (the rule's paths and the exclusions, hashed) and the files it did not get to. Every other file in scope was reviewed
 * at that commit, so the next run starts with these and with whatever changed since.
 */
export interface WeeklyState { v: 1; area: string; sha: string; scope: string; pending: string[] }
export interface Resume { todo: Set<string> | null; from?: string; note: string }
const MARKER = /<!--\s*codehawk:weekly-state=([A-Za-z0-9_-]+)\s*-->/;
// Far under GitHub's 65,536 character issue body: a list of 900 paths compresses to about 10,000 characters.
const MAX_MARKER = 40_000;
const MAX_JSON = 4 * 1024 * 1024;

/** The hidden marker for a summary body, or null when the list is too large to carry (the next run then starts over). */
export function stateMarker({ area, sha, scope, pending }: { area: string; sha: string; scope: string; pending: string[] }) {
  const json = JSON.stringify({ v: 1, area, sha, scope, pending: [...pending].sort() });
  const marker = `<!-- codehawk:weekly-state=${gzipSync(json).toString("base64url")} -->`;
  return marker.length <= MAX_MARKER ? marker : null;
}

/** The record in an issue body, or null when there is none or it does not read as one. */
export function readState(body: unknown): WeeklyState | null {
  const match = MARKER.exec(String(body ?? ""));
  if (!match) return null;
  try {
    const value = JSON.parse(gunzipSync(Buffer.from(match[1]!, "base64url"), { maxOutputLength: MAX_JSON }).toString("utf8"));
    if (value?.v !== 1 || typeof value.area !== "string" || !/^[0-9a-f]{40}$/.test(value.sha) || typeof value.scope !== "string"
      || !Array.isArray(value.pending) || !value.pending.every((file: unknown) => typeof file === "string")) return null;
    return value as WeeklyState;
  } catch {
    return null;
  }
}

/**
 * The newest record for `area` among the bot's issues. Only issues a bot opened count: a person's issue is never read as
 * a record of what was reviewed.
 */
export function lastState(issues: { number: number; body?: string | null; user?: { type?: string } | null }[], area: string) {
  const own = issues.filter((issue) => issue.user?.type === "Bot").sort((a, b) => b.number - a.number);
  for (const issue of own) {
    const state = readState(issue.body);
    if (state?.area === area) return state;
  }
  return null;
}

/**
 * Which files are still to review. Null means all of them: there is no record, the scope changed, or the recorded
 * commit is not in this checkout's history. `note` says which, for the log and the summary.
 */
export function resumeFrom({ state, scope, sha, git }: { state: WeeklyState | null; scope: string; sha: string; git: Pick<AreaReader, "changedBetween"> }): Resume {
  if (!state) return { todo: null, note: "no earlier review of this area is recorded, so every file is still to review" };
  if (state.scope !== scope) return { todo: null, note: "the area's paths or exclusions changed since the last review, so every file is still to review" };
  const changed = git.changedBetween?.(state.sha, sha) ?? null;
  if (changed === null) {
    return { todo: null, note: `the last reviewed commit ${state.sha.slice(0, 7)} is not in this checkout, so every file is still to review` };
  }
  return {
    todo: new Set([...state.pending, ...changed]),
    from: state.sha,
    note: `continuing from the review at ${state.sha.slice(0, 7)}: files left over then and files changed since come first`,
  };
}
