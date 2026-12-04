import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkLocation,
  findingProblems,
  fingerprint,
  gitReader,
  normalisePath,
  parseFindings,
  toFinding,
} from "./findings.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const good = {
  title: "A failed project activation leaves onboarding unable to retry",
  severity: "Blocker",
  kind: "bug",
  file: "apps/web/src/components/onboarding/setup-step.tsx",
  line: 31,
  failing_case: "Activation fails once, the retry button stays disabled.",
  evidence: "setBusy(true)",
};

test("normalisePath strips the runner prefix, ./, backticks and a line suffix", () => {
  assert.deepEqual(normalisePath("/home/runner/work/example-repo/example-repo/apps/web/src/lib/auth/two-factor.ts:40"), {
    path: "apps/web/src/lib/auth/two-factor.ts",
    line: 40,
  });
  assert.deepEqual(normalisePath("`./apps/web/a.ts`"), { path: "apps/web/a.ts", line: null });
  assert.deepEqual(normalisePath("apps/web/a.ts#L12-L20"), { path: "apps/web/a.ts", line: 12 });
  assert.deepEqual(normalisePath("/apps/web/a.ts:7-9"), { path: "apps/web/a.ts", line: 7 });
});

test("toFinding lowercases severity and kind and keeps the shape", () => {
  const { finding } = toFinding(good);
  assert.deepEqual(finding, { ...good, severity: "blocker" });
});

test("toFinding takes the line from the path when no line is given", () => {
  const { finding } = toFinding({ ...good, line: undefined, file: "`apps/web/x.ts:9`" });
  assert.equal(finding!.file, "apps/web/x.ts");
  assert.equal(finding!.line, 9);
});

test("toFinding keeps valid related evidence and refuses malformed provenance", () => {
  const related_evidence = { repository: "acme/consumer", file: "src/price.ts", line: 3 };
  assert.deepEqual(toFinding({ ...good, related_evidence }).finding!.related_evidence, related_evidence);
  assert.deepEqual(toFinding({ ...good, related_evidence: { repository: "missing-owner", file: "../secret", line: 0 } }).problems, [
    "related_evidence.repository must be owner/repository",
    "related_evidence.file must be a path inside the related repository",
    "related_evidence.line must be a whole number from 1",
  ]);
});

test("toFinding names every problem", () => {
  const { problems } = toFinding({ title: "", severity: "huge", kind: "style", file: "../etc/passwd", line: 0 });
  assert.deepEqual(problems, [
    "title is missing",
    "severity must be one of blocker, small, theoretical",
    "kind must be one of security, bug",
    "file must be a path inside the repository",
    "line must be a whole number from 1",
    "failing_case is missing",
    "evidence is missing",
  ]);
});

test("parseFindings reads an object or an array and reports what it rejects", () => {
  const bad = { ...good, severity: "medium" };
  const fromObject = parseFindings(JSON.stringify({ findings: [good, bad] }));
  assert.equal(fromObject.findings.length, 1);
  assert.deepEqual(fromObject.rejected, [{ index: 1, title: good.title, problems: ["severity must be one of blocker, small, theoretical"] }]);
  assert.equal(parseFindings([good]).findings.length, 1);
  assert.deepEqual(parseFindings("not json").rejected[0]!.problems, ["the answer is not valid JSON"]);
  assert.deepEqual(parseFindings({ nope: 1 }).rejected[0]!.problems, ["no findings array"]);
});

test("findingProblems is empty for a clean answer and numbered otherwise", () => {
  assert.deepEqual(findingProblems({ findings: [good] }), []);
  assert.deepEqual(findingProblems({ findings: [good, { ...good, line: "x" }] }), ["finding 2: line must be a whole number from 1"]);
});

test("small JSON fixtures require evidence and retain paths, lines and kinds", () => {
  const { findings, rejected } = parseFindings(fixture("findings.json"));
  assert.deepEqual(rejected, []);
  assert.equal(findings.length, 3);
  assert.equal(findings[0]!.file, "apps/web/src/lib/auth/session.ts");
  assert.equal(findings[0]!.line, 3);
  assert.equal(findings[0]!.kind, "security");
  assert.equal(findings[0]!.severity, "blocker");
  assert.deepEqual(toFinding({ ...good, evidence: "" }).problems, ["evidence is missing"]);
});

test("fingerprint ignores the line, path prefixes and title punctuation, and differs by file or title", () => {
  const a = toFinding(good).finding!;
  const moved = { ...a, line: 99, file: "./apps/web/src/components/onboarding/setup-step.tsx" };
  const reworded = { ...a, title: "A failed project activation, leaves onboarding unable to retry!" };
  assert.equal(fingerprint(a!), fingerprint(moved));
  assert.equal(fingerprint(a!), fingerprint(reworded));
  assert.notEqual(fingerprint(a!), fingerprint({ ...a, file: "apps/web/other.ts" }));
  assert.notEqual(fingerprint(a!), fingerprint({ ...a, title: "Something else" }));
  assert.match(fingerprint(a!), /^[0-9a-f]{16}$/);
});

test("different JSON fixture findings have distinct fingerprints", () => {
  const { findings } = parseFindings(fixture("findings.json"));
  assert.equal(new Set(findings.map(fingerprint)).size, 3);
});

test("checkLocation refuses a missing file and a line past the end", async () => {
  const reader = { lineCount: async (sha: string, path: string) => (path === "a.ts" ? 10 : null) };
  const sha = "0123456789abcdef";
  assert.deepEqual(await checkLocation({ file: "a.ts", line: 10 }, { sha, reader }), { ok: true });
  assert.equal((await checkLocation({ file: "a.ts", line: 11 }, { sha, reader })).ok, false);
  assert.match((await checkLocation({ file: "b.ts", line: 1 }, { sha, reader })).reason!, /does not exist at 0123456/);
});

test("gitReader counts lines of a stored file and returns null for a missing one", () => {
  const dir = mkdtempSync(join(tmpdir(), "git-reader-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: readonly string[], input?: string) => execFileSync("git", args, { cwd: dir, input, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  const blob = git(["hash-object", "-w", "--stdin"], "one\ntwo\nthree\n");
  const tree = git(["mktree"], `100644 blob ${blob}\tpackage.json\n`);
  const reader = gitReader(dir);
  assert.equal(reader.lineCount(tree, "package.json"), 3);
  assert.equal(reader.lineCount(tree, "no/such/file.ts"), null);
});
