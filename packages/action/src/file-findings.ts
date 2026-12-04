import type { Finding } from "./findings.ts";
import type { GitHub } from "./github.ts";
interface LabelOptions { autoFix?: string[]; fixLabel?: string }
interface IssueOptions extends LabelOptions { repo: string; sha: string; source: string; fp?: string }
interface FilingSummary { filed: { fp: string; number: number; url: string; title: string }[]; seenAgain: { fp: string; number: number; state: string; title: string }[]; repeatedInRun: { fp: string; title: string }[] }
import { fingerprint } from "./findings.ts";
import { BOT_LABEL, blobUrl, fingerprintMarker, modelText } from "./github.ts";

const SEVERITY_NAME: Record<string, string> = { blocker: "Blocker", small: "Small", theoretical: "Theoretical" };

/** A fence longer than any run of backticks in the text, so quoted code cannot close it early. */
function fenced(text: unknown) {
  const longest = Math.max(2, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/** `autoFix` names the severities whose issues also get `fixLabel`, so the fix bot picks them up. */
export function issueLabels(finding: Pick<Finding, "kind" | "severity">, { autoFix = [], fixLabel = "" }: LabelOptions = {}) {
  const labels = [BOT_LABEL, "bug", `severity: ${finding.severity}`];
  if (finding.kind === "security") labels.splice(2, 0, "security");
  if (fixLabel && autoFix.includes(finding.severity)) labels.push(fixLabel);
  return labels;
}

/** The issue for one confirmed finding. `source` says which review found it, such as "weekly review of auth-onboarding". */
export function issueFor(finding: Finding, { repo, sha, source, fp = fingerprint(finding), autoFix = [], fixLabel = "" }: IssueOptions) {
  const where = `[\`${finding.file}\` line ${finding.line}](${blobUrl(repo, sha, finding.file, finding.line)})`;
  const body = [
    `**Severity:** ${SEVERITY_NAME[finding.severity]}`,
    `**Kind:** ${finding.kind}`,
    `**Where:** ${where}`,
    "",
    "**Failing case**",
    "",
    finding.failing_case,
    ...(finding.evidence ? ["", "**Evidence**", "", fenced(finding.evidence)] : []),
    "",
    `Found by Code Hawk (${source}) at ${sha.slice(0, 7)}.`,
  ].join("\n");
  return { title: modelText(finding.title), body: `${modelText(body)}\n\n${fingerprintMarker(fp)}`, labels: issueLabels(finding, { autoFix, fixLabel }) };
}

/**
 * Files confirmed findings as issues. A finding whose fingerprint is already on a bot issue, open or closed, gets a
 * short "seen again" comment there instead: a closed issue stays closed. Two findings with one fingerprint in the
 * same run are filed once.
 */
export async function fileFindings({ github, findings, repo, sha, source, date = new Date().toISOString().slice(0, 10), autoFix = [], fixLabel = "" }: IssueOptions & { github: Pick<GitHub, "ensureLabels" | "issuesByFingerprint" | "comment" | "createIssue">; findings: Finding[]; date?: string }) {
  await github.ensureLabels();
  const known = await github.issuesByFingerprint();
  const summary: FilingSummary = { filed: [], seenAgain: [], repeatedInRun: [] };
  const thisRun = new Set();
  for (const finding of findings) {
    const fp = fingerprint(finding);
    if (thisRun.has(fp)) {
      summary.repeatedInRun.push({ fp, title: finding.title });
      continue;
    }
    thisRun.add(fp);
    const existing = known.get(fp);
    if (existing) {
      const link = blobUrl(repo, sha, finding.file, finding.line);
      await github.comment(existing.number, modelText(`Seen again on ${date} at ${sha.slice(0, 7)} ([\`${finding.file}\` line ${finding.line}](${link})).`));
      summary.seenAgain.push({ fp, number: existing.number, state: existing.state, title: existing.title });
      continue;
    }
    const issue = issueFor(finding, { repo, sha, source, fp, autoFix, fixLabel });
    const created = await github.createIssue(issue);
    summary.filed.push({ fp, number: created.number, url: created.url, title: finding.title });
  }
  return summary;
}
