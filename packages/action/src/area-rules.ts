import type { GitHub } from "./github.ts";
export interface AreaRule { path: string; globs: string[]; text: string }
import { matchesGlob } from "node:path";
import { rulePaths } from "./weekly-context.ts";
import { blobUrl } from "./github.ts";

const MAX_RULE_FILES = 50;

const encode = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/**
 * The area rule files at `sha` that carry a `paths:` list, read through the API so the pull request cannot change its own
 * rules. A missing folder means no rules.
 */
export async function loadAreaRules({ github, repo, sha, dir }: { github: Pick<GitHub, "request">; repo: string; sha: string; dir: string }) {
  const ref = `ref=${encodeURIComponent(sha)}`;
  const { data: listing, status } = await github.request("GET", `/repos/${repo}/contents/${encode(dir)}?${ref}`, undefined, { allow: [404] });
  if (status === 404 || !Array.isArray(listing)) return [];
  const entries = listing.filter((e) => e.type === "file" && /\.md$/.test(e.name)).sort((a, b) => a.path.localeCompare(b.path)).slice(0, MAX_RULE_FILES);
  const rules = [];
  for (const entry of entries) {
    const { data } = await github.request("GET", `/repos/${repo}/contents/${encode(entry.path)}?${ref}`);
    if (data?.encoding !== "base64" || typeof data.content !== "string") continue;
    const text = Buffer.from(data.content, "base64").toString("utf8");
    const globs = rulePaths(text);
    if (globs.length) rules.push({ path: entry.path, globs, text });
  }
  return rules;
}

/** The rules whose globs match any of the changed `files`, in path order. */
export function rulesFor(files: string[], rules: AreaRule[]) {
  return rules.filter((rule: { globs: string[]; }) => files.some((file: string) => rule.globs.some((glob: string) => matchesGlob(file, glob)))).sort((a, b) => a.path.localeCompare(b.path));
}

const HEADER = 'Repository rule files for the files in this chunk. When a finding breaks one of them, name that file in the finding\'s "rule" field.\n';

/** The rule text for a prompt, at most `maxChars` in all, split evenly between the files. Empty without rules or room. */
export function rulesPrompt(rules: AreaRule[], maxChars: number) {
  if (!rules.length || !(maxChars > 0)) return "";
  const heading = (rule: AreaRule) => `\n### ${rule.path}\n`;
  const fixed = 1 + HEADER.length + rules.reduce((sum, rule) => sum + heading(rule).length + 1, 0);
  const share = Math.floor((maxChars - fixed) / rules.length);
  if (share < 1) return "";
  return `\n${HEADER}${rules.map((rule) => `${heading(rule)}${rule.text.slice(0, share)}\n`).join("")}`;
}

export function contextUsedLine(repo: string, sha: string, path: string) {
  return `**Context used:** ${path} ([source](${blobUrl(repo, sha, path)}))`;
}
