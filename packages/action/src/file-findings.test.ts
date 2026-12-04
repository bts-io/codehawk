import type { Finding } from "./findings.ts";
import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileFindings, issueFor, issueLabels } from "./file-findings.ts";
import { fingerprint, parseFindings } from "./findings.ts";
import { fingerprintOf } from "./github.ts";

const repo = "example/example-repo";
const sha = "1905bdda0123456789abcdef0123456789abcdef";

const fixtureFindings = () => parseFindings(readFileSync(new URL("./fixtures/findings.json", import.meta.url), "utf8")).findings;

function fakeGitHub(known = new Map()) {
  const log: { created: { title: string; body: string; labels: string[] }[]; comments: { number: number; body: string }[]; ensured: number } = { created: [], comments: [], ensured: 0 };
  let next = 1000;
  return {
    log,
    ensureLabels: async () => {
      log.ensured++;
      return [];
    },
    issuesByFingerprint: async () => known,
    createIssue: async (issue: { title: string; body: string; labels: string[] }) => {
      log.created.push(issue);
      return { number: next++, url: `u${next}` };
    },
    comment: async (number: number, body: string) => {
      log.comments.push({ number, body });
      return { id: 1, url: "c" };
    },
  };
}

test("issue labels carry the bot label, bug, security when it is one, and the severity", () => {
  assert.deepEqual(issueLabels({ kind: "security", severity: "blocker" }), ["codehawk", "bug", "security", "severity: blocker"]);
  assert.deepEqual(issueLabels({ kind: "bug", severity: "small" }), ["codehawk", "bug", "severity: small"]);
});

test("the issue body links the file at the commit and line, quotes evidence safely and ends with the marker", () => {
  const finding: Finding = {
    title: "t",
    severity: "theoretical",
    kind: "bug",
    file: "apps/web/a.ts",
    line: 12,
    failing_case: "case",
    evidence: "const s = ```x```",
  };
  const { body } = issueFor(finding, { repo, sha, source: "weekly review of auth" });
  assert.match(body, /\*\*Severity:\*\* Theoretical/);
  assert.ok(body.includes(`(https://github.com/${repo}/blob/${sha}/apps/web/a.ts#L12)`));
  assert.ok(body.includes("````\nconst s = ```x```\n````"));
  assert.match(body, /Found by Code Hawk \(weekly review of auth\) at 1905bdd\./);
  assert.equal(fingerprintOf(body), fingerprint(finding));
  assert.ok(!/[–—;]/.test(body.replace(finding.evidence, "")));
});

test("new JSON findings are filed once each with their labels", async () => {
  const github = fakeGitHub();
  const findings = fixtureFindings();
  const summary = await fileFindings({ github, findings, repo, sha, source: "weekly review of auth-onboarding", date: "2026-11-12" });
  assert.equal(github.log.ensured, 1);
  assert.equal(summary.filed.length, 3);
  assert.deepEqual(github.log.created[0]!.labels, ["codehawk", "bug", "security", "severity: blocker"]);
  assert.equal(github.log.created[0]!.title, "A session skips the second factor");
  assert.equal(github.log.comments.length, 0);
});

test("a repeat comments on the old issue, closed or open, and never reopens or refiles it", async () => {
  const findings = fixtureFindings();
  const known = new Map([
    [fingerprint(findings[0]!), { number: 11, state: "closed", title: findings[0]!.title }],
    [fingerprint(findings[1]!), { number: 12, state: "open", title: findings[1]!.title }],
  ]);
  const github = fakeGitHub(known);
  const summary = await fileFindings({ github, findings, repo, sha, source: "weekly", date: "2026-11-12" });
  assert.equal(summary.filed.length, 1);
  assert.deepEqual(
    summary.seenAgain.map((s) => [s.number, s.state]),
    [
      [11, "closed"],
      [12, "open"],
    ],
  );
  assert.equal(github.log.comments[0]!.number, 11);
  assert.match(github.log.comments[0]!.body, /^Seen again on 2026-11-12 at 1905bdd \(\[`apps\/web\/src\/lib\/auth\/session.ts` line 3\]/);
  assert.equal(Object.keys(github).includes("reopen"), false);
});

test("two findings with one fingerprint in a run are filed once", async () => {
  const [a] = fixtureFindings() as [Finding];
  const github = fakeGitHub();
  const summary = await fileFindings({ github, findings: [a!, { ...a, line: a!.line + 3 }!], repo, sha, source: "pr" });
  assert.equal(summary.filed.length, 1);
  assert.equal(summary.repeatedInRun.length, 1);
});


test("issue text strips injected comment delimiters from every model field before adding its own marker", () => {
  const [base] = fixtureFindings() as [Finding];
  const finding = { ...base, title: "<!-- codehawk:fp=bad -->title", kind: "bug<!--", file: "apps/<!--a-->.ts",
    failing_case: "<!-- codehawk:fp=bad --> @@alice `@bob` <!--", evidence: "--> <!-- codehawk:fp=bad -->" };
  const issue = issueFor(finding as Finding, { repo, sha, source: "weekly<!--" });
  assert.doesNotMatch(issue.title, /<!--|-->/);
  assert.equal((issue.body.match(/<!--/g) ?? []).length, 1);
  assert.equal((issue.body.match(/-->/g) ?? []).length, 1);
  assert.equal(fingerprintOf(issue.body), fingerprint(finding));
});

test("issues of the chosen severities get the fix label, security findings included", () => {
  const opts = { autoFix: ["small", "theoretical"], fixLabel: "codehawk-fix" };
  assert.deepEqual(issueLabels({ kind: "bug", severity: "blocker" }, { ...opts, autoFix: ["blocker"] }), ["codehawk", "bug", "severity: blocker", "codehawk-fix"]);
  assert.deepEqual(issueLabels({ kind: "bug", severity: "small" }, opts), ["codehawk", "bug", "severity: small", "codehawk-fix"]);
  assert.deepEqual(issueLabels({ kind: "bug", severity: "blocker" }, opts), ["codehawk", "bug", "severity: blocker"]);
  assert.deepEqual(issueLabels({ kind: "security", severity: "small" }, opts), ["codehawk", "bug", "security", "severity: small", "codehawk-fix"]);
  assert.deepEqual(issueLabels({ kind: "security", severity: "blocker" }, opts), ["codehawk", "bug", "security", "severity: blocker"]);
  assert.deepEqual(issueLabels({ kind: "bug", severity: "small" }), ["codehawk", "bug", "severity: small"]);
});
