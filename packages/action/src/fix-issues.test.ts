import type { CompleteOptions, Spend } from "./gateway.ts";
import type { Exec, ExecOptions } from "./child-sandbox.ts";
import type { FixAnswer, WorkingTree } from "./fix-issues.ts";
import type { GitHub } from "./github.ts";
interface ApiBody { ref?: string; sha?: string; base_tree?: string; tree?: { mode: string; type: string; path: string; sha: string }[]; parents?: string[]; message?: string; [key: string]: unknown }
type ApiMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE" | "READY";
type ApiCall = { path?: string; number?: number; name?: string; title?: string; commentId?: number; event?: unknown; text?: boolean } & (
  { method: ApiMethod; body?: ApiBody | undefined } |
  { method: "PULL"; body: string; title: string; head: string; base: string; draft?: boolean } |
  { method: "COMMENT" | "REPLY"; body: string } |
  { method: "UNLABEL"; body?: never }
);
import { test } from "vitest";
import assert from "node:assert/strict";
import { createSpend, SpendCapError } from "./gateway.ts";
import {
  citedPaths, FIX_LABEL, FIX_MARKER, fixBranch, fixIssue, fixRef, issueSpend, parseIssueNumbers, pickIssues, publishFixes,
  recordProblems, runFixStage,
} from "./fix-issues.ts";

const SHA = "a".repeat(40);
const repo = "example/example-repo";
const settings = {
  label: FIX_LABEL, base_branch: "develop", output_tokens: 16_000,
  context_tokens: 40_000, max_usd: 3, max_usd_per_issue: 1, max_issues: 5, test_env: ["DATABASE_URL"], test_timeout_seconds: 600,
  test_commands: [{ paths: ["**/*.test.ts"], run: ["npx", "vitest", "run"] }], deny_paths: [],
};
const env = { PATH: "/bin", HOME: "/home/runner", CI: "true", DATABASE_URL: "postgres://localhost/t", CODEHAWK_GATEWAY_TOKEN: "gw-secret", GITHUB_TOKEN: "ghs_secret" };

const source = "export function total(xs: number[]) {\n  return xs.reduce((a, b) => a + b, 1);\n}\n";
const fixDiff = [
  "--- a/src/total.ts", "+++ b/src/total.ts", "@@ -1,3 +1,3 @@", " export function total(xs: number[]) {",
  "-  return xs.reduce((a, b) => a + b, 1);", "+  return xs.reduce((a, b) => a + b, 0);", " }",
  "--- /dev/null", "+++ b/src/total.test.ts", "@@ -0,0 +1 @@", "+test(\"empty is zero\", () => expect(total([])).toBe(0));", "",
].join("\n");
const workflowDiff = `${fixDiff}--- /dev/null\n+++ b/.github/workflows/x.yml\n@@ -0,0 +1 @@\n+on: push\n`;
const issue = { number: 12, title: "total starts at one", body: "**Where:** [`src/total.ts` line 2](https://github.com/x/y/blob/s/src/total.ts#L2)\n\nAn empty list totals 1.", state: "open" };

function memoryTree(files: Record<string, string> = { "src/total.ts": source }) {
  const map = new Map(Object.entries(files));
  return { map, read: (p: string) => (map.has(p) ? map.get(p)! : null), write: (p: string, t: string) => map.set(p, t), remove: (p: string) => map.delete(p) };
}

/** A gateway that answers with the next scripted value and records each prompt. */
function fakeGateway(answers: (FixAnswer | Error)[], { spend, usd = 0.1 }: { spend?: Spend; usd?: number } = {}) {
  const prompts: string[] = [];
  return {
    prompts,
    completeJson: async ({ prompt, validate }: CompleteOptions) => {
      prompts.push(prompt!);
      if (spend) spend.settle(spend.reserve("fixture-model", usd), { model: "fixture-model", input: 1, output: 1, usd, estimated: false });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      assert.deepEqual(validate!(next), [], JSON.stringify(next));
      return { value: next };
    },
  };
}

/** Test runs that answer with the next exit code, recording what ran and with which files on disk. */
function fakeExec(codes: number[], tree: WorkingTree) {
  const calls: { file: string; args: string[]; options: ExecOptions; source: string | null; test: string | null }[] = [];
  const exec: Exec = async (file, args, options) => {
    calls.push({ file, args, options, source: tree.read("src/total.ts"), test: tree.read("src/total.test.ts") });
    return { code: codes.shift() ?? 0, signal: null, timedOut: false, stdout: "1 failed", stderr: "" };
  };
  return { calls, exec };
}

const answer = { summary: "Start the total at zero", diff: fixDiff, cannot_fix: "" };

test("issue numbers from a dispatch are whole numbers, kept in order once each", () => {
  assert.deepEqual(parseIssueNumbers("12 34, 12\n56"), [12, 34, 56]);
  assert.deepEqual(parseIssueNumbers(""), []);
  assert.throws(() => parseIssueNumbers("12 abc"), /abc/);
});

test("the issues come from the dispatch list, or else the open labelled issues oldest first, never pull requests", async () => {
  const requests: string[] = [];
  const github = { request: async (method: string, path: string) => {
    requests.push(path);
    if (path.startsWith(`/repos/${repo}/issues?`)) return { data: [{ number: 5, state: "open" }, { number: 6, state: "open", pull_request: {} }, { number: 7, state: "open" }] };
    const n = Number(path.split("/").pop());
    return { data: { number: n, state: n === 34 ? "closed" : "open", ...(n === 56 ? { pull_request: {} } : {}) } };
  } };
  assert.deepEqual((await pickIssues({ github: github as Pick<GitHub, "request">, repo, label: FIX_LABEL, numbers: [12, 34, 56], max: 5 })).map((i) => i.number), [12]);
  const labelled = await pickIssues({ github: github as Pick<GitHub, "request">, repo, label: FIX_LABEL, numbers: [], max: 1 });
  assert.deepEqual(labelled.map((i) => i.number), [5]);
  assert.match(requests.at(-1)!, /labels=codehawk-fix&state=open&sort=created&direction=asc/);
});

test("branch names stay under fix/ and nothing else can be written", () => {
  assert.equal(fixBranch("2026-11-16", SHA), "fix/run-2026-11-16-aaaaaaa");
  assert.equal(fixRef("2026-11-16", SHA), "refs/heads/fix/run-2026-11-16-aaaaaaa");
  assert.throws(() => fixBranch("2026-11-16; main", SHA));
  assert.throws(() => fixBranch("2026-11-16", "main"));
  assert.deepEqual(citedPaths(issue.body), ["src/total.ts"]);
});

test("a fix whose test fails before and passes after is kept, run only through the test command with a scrubbed env", async () => {
  const tree = memoryTree();
  const { calls, exec } = fakeExec([1, 0], tree);
  const gateway = fakeGateway([structuredClone(answer)]);
  const result = await fixIssue({ issue, gateway, settings, tree, exec, env, cwd: "/work", log: () => {} });
  assert.equal(result.status, "fixed", result.reason);
  assert.deepEqual(result.testFiles, ["src/total.test.ts"]);
  assert.equal(calls.length, 2);
  assert.deepEqual([calls[0]!.file, ...calls[0]!.args], ["npx", "vitest", "run", "src/total.test.ts"]);
  assert.equal(calls[0]!.source, source, "before: only the test is applied");
  assert.ok(calls[0]!.test);
  assert.match(calls[1]!.source!, /a \+ b, 0\)/, "after: the whole fix is applied");
  for (const call of calls) {
    assert.deepEqual(call.options.env, { PATH: "/bin", HOME: "/home/runner", CI: "true", DATABASE_URL: "postgres://localhost/t" });
    assert.equal(call.options.cwd, "/work");
    assert.equal(call.options.timeoutMs, 600_000);
  }
  assert.match(gateway.prompts[0]!, /total starts at one/);
  assert.match(gateway.prompts[0]!, /src\/total\.ts/);
  assert.match(tree.read("src/total.ts")!, /a \+ b, 0\)/);
});

test("a test that already passes before the fix is retried once with the reason, then the issue fails and the tree is put back", async () => {
  const tree = memoryTree();
  const { calls, exec } = fakeExec([0, 0], tree);
  const gateway = fakeGateway([structuredClone(answer), structuredClone(answer)]);
  const result = await fixIssue({ issue, gateway, settings, tree, exec, env, cwd: "/work", log: () => {} });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /passed before the fix/);
  assert.equal(gateway.prompts.length, 2);
  assert.match(gateway.prompts[1]!, /passed before the fix/);
  assert.equal(calls.length, 2);
  assert.equal(tree.read("src/total.ts"), source);
  assert.equal(tree.read("src/total.test.ts"), null);
});

test("a fix still failing after the change is retried with the test output, and a second pass is kept", async () => {
  const tree = memoryTree();
  const { calls, exec } = fakeExec([1, 1, 1, 0], tree);
  const gateway = fakeGateway([structuredClone(answer), structuredClone(answer)]);
  const result = await fixIssue({ issue, gateway, settings, tree, exec, env, cwd: "/work", log: () => {} });
  assert.equal(result.status, "fixed");
  assert.equal(calls.length, 4);
  assert.match(gateway.prompts[1]!, /still failed after the fix/);
  assert.match(gateway.prompts[1]!, /1 failed/);
});

test("a diff touching .github never runs, and after the retry the issue fails naming the path", async () => {
  const tree = memoryTree();
  const { calls, exec } = fakeExec([], tree);
  const bad = { ...answer, diff: workflowDiff };
  const gateway = fakeGateway([structuredClone(bad), structuredClone(bad)]);
  const result = await fixIssue({ issue, gateway, settings, tree, exec, env, cwd: "/work", log: () => {} });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /\.github\/workflows\/x\.yml/);
  assert.equal(calls.length, 0);
  assert.equal(tree.read("src/total.ts"), source);
});

test("a model that says it cannot fix the issue is reported in its own words, cleaned, and nothing runs", async () => {
  const tree = memoryTree();
  const { calls, exec } = fakeExec([], tree);
  const gateway = fakeGateway([{ summary: "", diff: "", cannot_fix: "The cited line <!-- x --> is generated code" }]);
  const result = await fixIssue({ issue, gateway, settings, tree, exec, env, cwd: "/work", log: () => {} });
  assert.deepEqual([result.status, result.reason], ["failed", "the model could not fix it: The cited line  x  is generated code"]);
  assert.equal(calls.length, 0);
});

test("each issue stops at its own cap, the run stops at the run cap, and a later fix builds on the earlier one", async () => {
  const runSpend = createSpend(3);
  const perIssue = issueSpend(runSpend, 1);
  perIssue.settle(perIssue.reserve("m", 0.9), { model: "m", usd: 0.9 });
  assert.throws(() => perIssue.reserve("m", 0.2), SpendCapError);
  assert.equal(runSpend.spent(), 0.9);

  const tree = memoryTree();
  const issues = [issue, { ...issue, number: 34, title: "second" }, { ...issue, number: 56, title: "third" }];
  const sources: (string|null|undefined)[] = [];
  const exec = async () => { sources.push(tree.read("src/total.ts")); return { code: sources.length % 2 ? 1 : 0, signal: null, timedOut: false, stdout: "", stderr: "" }; };
  const second = [
    "--- a/src/total.ts", "+++ b/src/total.ts", "@@ -1,3 +1,3 @@", " export function total(xs: number[]) {",
    "-  return xs.reduce((a, b) => a + b, 0);", "+  return xs.reduce((a, b) => a + b, 0) || 0;", " }",
    "--- /dev/null", "+++ b/src/second.test.ts", "@@ -0,0 +1 @@", "+test(\"x\", () => {});", "",
  ].join("\n");
  const scripted = [structuredClone(answer), { summary: "Second", diff: second, cannot_fix: "" }];
  const record = await runFixStage({
    issues, settings: { ...settings, max_usd: 1.2, max_usd_per_issue: 0.6 }, tree, exec, env, cwd: "/work", repo,
    base: { branch: "develop", sha: SHA }, log: () => {},
    makeGateway: (spend) => fakeGateway(scripted, { spend, usd: 0.5 }),
  });
  assert.deepEqual(record.results.map((r) => [r.number, r.status]), [[12, "fixed"], [34, "fixed"], [56, "failed"]]);
  assert.match(sources[2]!, /a \+ b, 0\)/, "the second issue's run sees the first fix");
  assert.match(record.results[2]!.reason, /run's spend cap/);
  assert.equal(record.base.sha, SHA);
  assert.deepEqual(recordProblems(record), []);
});

/** A GitHub fake for the publish stage: contents at any ref, git objects, refs, pulls and comments. */
function fakeGitHub({ files = { "src/total.ts": source }, refConflict = [], compare = "ahead" }: { files?: Record<string, string>; refConflict?: string[]; compare?: string } = {}) {
  const calls: ApiCall[] = [];
  const commitShas: string[] = [];
  let n = 0;
  const github = {
    calls,
    commitShas,
    request: async (method: string, path: string, body: ApiBody | undefined) => {
      calls.push({ method: method as ApiMethod, path, body });
      if (method === "GET" && path.includes("/compare/")) return { status: 200, data: { status: compare } };
      if (method === "GET" && path.includes("/contents/")) {
        const p = decodeURIComponent(path.split("/contents/")[1]!.split("?")[0]!);
        if (!(p in files)) { const e = new Error("404"); (e as Error & { status: number }).status = 404; throw e; }
        return { status: 200, data: { encoding: "base64", content: Buffer.from(files[p]!).toString("base64") } };
      }
      if (method === "GET" && path.includes("/git/commits/")) return { status: 200, data: { tree: { sha: `tree-${path.split("/").pop()}` } } };
      if (method === "POST" && path.endsWith("/git/blobs")) return { status: 201, data: { sha: `blob-${++n}` } };
      if (method === "POST" && path.endsWith("/git/trees")) return { status: 201, data: { sha: `tree-${++n}` } };
      if (method === "POST" && path.endsWith("/git/commits")) { const sha = String(++n).padStart(40, "c"); commitShas.push(sha); return { status: 201, data: { sha } }; }
      if (method === "POST" && path.endsWith("/git/refs")) {
        if (refConflict.includes(body!.ref!)) { const e = new Error("422 Reference already exists"); (e as Error & { status: number }).status = 422; throw e; }
        return { status: 201, data: { ref: body!.ref } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    createPull: async (pull: Parameters<GitHub["createPull"]>[0]) => { calls.push({ method: "PULL", ...pull }); const number = 100 + calls.filter((c) => c.method === "PULL").length; return { number, url: `https://github.com/${repo}/pull/${number}`, nodeId: `PR_${number}` }; },
    comment: async (number: number, body: string) => { calls.push({ method: "COMMENT", number, body }); return { id: 1, url: "u" }; },
    removeLabel: async (number: number, name: string) => calls.push({ method: "UNLABEL", number, name }),
  };
  return github as typeof github & Pick<GitHub, "request" | "comment" | "removeLabel" | "createPull">;
}

const fixedResult = (number: number, diff = fixDiff) => ({ number, title: `Issue ${number}`, status: "fixed", reason: "", summary: "Start @alice the total at zero", diff,
  testFiles: ["src/total.test.ts"], commands: ["npx vitest run src/total.test.ts"], spent: 0.25, cap: 1 });
const record = (results: { number: number; title: string; status: string; reason: string; summary: string; diff: string; testFiles: string[]; commands: string[]; spent: number; cap: number; }[]) => ({ version: 1, repo, base: { branch: "develop", sha: SHA }, results });

const now = new Date("2026-11-16T10:00:00Z");
const BRANCH_NAME = "fix/run-2026-11-16-aaaaaaa";
const secondDiff = fixDiff.replace("+++ b/src/total.test.ts", "+++ b/src/other.test.ts").replace("--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1,3 +1,3 @@\n export function total(xs: number[]) {\n-  return xs.reduce((a, b) => a + b, 1);\n+  return xs.reduce((a, b) => a + b, 0);\n }\n", "--- /dev/null\n+++ b/src/other.ts\n@@ -0,0 +1 @@\n+export const other = 1;\n");

test("fixes go up as one draft pull request with one commit per issue, chained, one branch created once, and each issue hears where", async () => {
  const github = fakeGitHub();
  const failed = { number: 56, title: "Issue 56", status: "failed", reason: "the test passed before the fix", summary: "", diff: "", testFiles: [], commands: [], spent: 0.3, cap: 1 };
  const out = await publishFixes({ github, repo, record: record([fixedResult(12), fixedResult(34, secondDiff), failed]), eligible: [12, 34, 56], settings, now, log: () => {} });
  assert.deepEqual(out.pulls.map((p) => [p.number, p.issues]), [[101, [12, 34]]]);

  const commits = github.calls.filter((c) => c.method === "POST" && c.path!.endsWith("/git/commits"));
  assert.equal(commits.length, 2);
  assert.deepEqual((commits[0]!.body! as ApiBody).parents, [SHA]);
  assert.match((commits[0]!.body! as ApiBody).message!, /^fix\(issue-12\): Start/);
  assert.match((commits[0]!.body! as ApiBody).message!, /\n\nFixes #12\n\n\[skip ci\]$/);
  assert.match((commits[1]!.body! as ApiBody).message!, /^fix\(issue-34\): Start/);
  assert.match((commits[1]!.body! as ApiBody).message!, /\n\nFixes #34\n\n\[skip ci\]$/);
  assert.deepEqual((commits[1]!.body! as ApiBody).parents, [github.commitShas[0]], "the second commit is the child of the first");
  const trees = github.calls.filter((c) => c.path?.endsWith("/git/trees")).map((c) => c.body);
  assert.equal((trees[0]! as ApiBody).base_tree, `tree-${SHA}`);
  assert.equal((trees[1]! as ApiBody).base_tree, `tree-${github.commitShas[0]}`);
  assert.ok(trees.every((t) => (t! as ApiBody).tree!.every((e: { mode: string; type: string; }) => e.mode === "100644" && e.type === "blob")));

  const refs = github.calls.filter((c) => c.path?.endsWith("/git/refs"));
  assert.equal(refs.length, 1, "the ref is created once");
  assert.equal((refs[0]!.body! as ApiBody).ref, `refs/heads/${BRANCH_NAME}`);
  assert.equal((refs[0]!.body! as ApiBody).sha, github.commitShas.at(-1), "at the last commit");
  assert.ok(github.calls.indexOf(refs[0]!) > github.calls.indexOf(commits[1]!), "after every commit is built");

  const pulls = github.calls.filter((c) => c.method === "PULL");
  assert.equal(pulls.length, 1);
  assert.deepEqual([pulls[0]!.title, pulls[0]!.head, pulls[0]!.base, pulls[0]!.draft], ["Code Hawk fixes for 2026-11-16", BRANCH_NAME, "develop", true]);
  assert.match(pulls[0]!.body, /^<!-- /);
  assert.ok(pulls[0]!.body.includes(FIX_MARKER));
  assert.ok(pulls[0]!.body.includes("Commits end with `[skip ci]` so repository CI does not run model-written code with its secrets until a person pushes a commit to the branch."));
  assert.match(pulls[0]!.body, /^Fixes #12$/m);
  assert.match(pulls[0]!.body, /^Fixes #34$/m);
  assert.doesNotMatch(pulls[0]!.body, /Fixes #56/);
  assert.match(pulls[0]!.body, /npx vitest run src\/total\.test\.ts/);
  assert.match(pulls[0]!.body, /`src\/total\.test\.ts`/);
  assert.match(pulls[0]!.body, /Model spend \$0\.5000 in all, #12 \$0\.2500, #34 \$0\.2500\./);
  assert.doesNotMatch(pulls[0]!.body, /Stacked/);

  const comments = github.calls.filter((c) => c.method === "COMMENT");
  assert.deepEqual(comments.map((c) => c.number).sort(), [12, 34, 56]);
  assert.match((comments.find((c) => c.number === 12)!.body! as string), /opened #101\b/);
  assert.match((comments.find((c) => c.number === 34)!.body! as string), /opened #101\b/);
  assert.match((comments.find((c) => c.number === 56)!.body! as string), /could not fix this: the test passed before the fix/);
  assert.ok(comments.every((c) => (c.body as string).includes(FIX_MARKER)));
  assert.deepEqual(github.calls.filter((c) => c.method === "UNLABEL").map((c) => c.number).sort(), [12, 34, 56]);
  assert.ok(github.calls.every((c) => c.method !== "READY"));

  for (const call of github.calls) {
    assert.ok(!["PATCH", "PUT", "DELETE"].includes(call.method), `${call.method} ${call.path}`);
    assert.doesNotMatch(String(call.path ?? ""), /\/merge|\/git\/refs\/heads\/(?!fix\/)/);
    assert.notEqual((call.body as ApiBody)?.state, "closed");
  }
});

test("an issue fix comment links the draft pull request once", async () => {
  const github = fakeGitHub();
  const out = await publishFixes({ github, repo, record: record([fixedResult(12)]), eligible: [12], settings, now, log: () => {} });
  assert.equal(out.pulls[0]?.number, 101);

  const comment = github.calls.find((call) => call.method === "COMMENT" && call.number === 12);
  assert.match(comment!.body as string, /opened #101 with a fix/);
  assert.doesNotMatch(comment!.body as string, /\/pull\/101\b/);
});

test("an issue whose fix does not apply is skipped, told why, and the next commit chains on the one before", async () => {
  const github = fakeGitHub();
  const broken = fixedResult(34, fixDiff.replace("a + b, 1)", "a + b, 9)"));
  const out = await publishFixes({ github, repo, record: record([fixedResult(12), broken, fixedResult(56, secondDiff)]), eligible: [12, 34, 56], settings, now, log: () => {} });
  assert.deepEqual(out.pulls[0]!.issues, [12, 56]);
  const commits = github.calls.filter((c) => c.method === "POST" && c.path!.endsWith("/git/commits")).map((c) => c.body);
  assert.equal(commits.length, 2);
  assert.deepEqual((commits[0]! as ApiBody).parents, [SHA]);
  assert.deepEqual((commits[1]! as ApiBody).parents, [github.commitShas[0]]);
  assert.equal(github.calls.filter((c) => c.path?.endsWith("/git/refs")).length, 1);
  assert.match((github.calls.find((c) => c.method === "COMMENT" && c.number === 34)!.body! as string), /could not fix this: the fix does not apply on develop/);
  assert.match(github.calls.find((c) => c.method === "PULL")!.body, /Fixes #56/);
  assert.doesNotMatch(github.calls.find((c) => c.method === "PULL")!.body, /Fixes #34/);
});

test("no pull request and no branch when nothing was fixed, and every issue is told", async () => {
  const github = fakeGitHub();
  const failed = (number: number) => ({ number, title: `Issue ${number}`, status: "failed", reason: "the model could not fix it", summary: "", diff: "", testFiles: [], commands: [], spent: 0.1, cap: 1 });
  const out = await publishFixes({ github, repo, record: record([failed(12), failed(34)]), eligible: [12, 34], settings, now, log: () => {} });
  assert.deepEqual(out.pulls, []);
  assert.equal(github.calls.filter((c) => c.method === "PULL" || c.path?.endsWith("/git/refs") || c.path?.endsWith("/git/commits")).length, 0);
  assert.deepEqual(github.calls.filter((c) => c.method === "COMMENT").map((c) => c.number), [12, 34]);
  assert.deepEqual(github.calls.filter((c) => c.method === "UNLABEL").map((c) => c.number), [12, 34]);
});

test("the publish stage checks the fix stage's record again: a workflow edit or an issue not picked is never pushed", async () => {
  const github = fakeGitHub();
  const tainted = fixedResult(12, workflowDiff);
  const out = await publishFixes({ github, repo, record: record([tainted, fixedResult(99)]), eligible: [12], settings, log: () => {} });
  assert.deepEqual(out.pulls, []);
  assert.equal(github.calls.filter((c) => c.path?.includes("/git/")).length, 0);
  const comments = github.calls.filter((c) => c.method === "COMMENT");
  assert.deepEqual(comments.map((c) => c.number), [12]);
  assert.match((comments[0]!.body! as string), /\.github\/workflows\/x\.yml/);
  assert.match(recordProblems({ ...record([]), base: { branch: "develop", sha: "nope" } }).join(), /sha/);
  assert.match(recordProblems({ ...record([]), base: { branch: "main; rm", sha: SHA } }).join(), /branch/);
});

test("nothing is written when the fixed commit is no longer on the base branch", async () => {
  const github = fakeGitHub({ compare: "diverged" });
  await assert.rejects(publishFixes({ github, repo, record: record([fixedResult(12)]), eligible: [12], settings, now, log: () => {} }), /not on develop/);
  assert.ok(github.calls.every((c) => c.method === "GET"));
});

test("a branch that already exists fails every fixed issue and opens no pull request", async () => {
  const github = fakeGitHub({ refConflict: [`refs/heads/${BRANCH_NAME}`] });
  const out = await publishFixes({ github, repo, record: record([fixedResult(12), fixedResult(34, secondDiff)]), eligible: [12, 34], settings, now, log: () => {} });
  assert.deepEqual(out.pulls, []);
  assert.equal(github.calls.filter((c) => c.method === "PULL").length, 0);
  for (const n of [12, 34]) assert.match((github.calls.find((c) => c.method === "COMMENT" && c.number === n)!.body! as string), /fix\/run-2026-11-16-aaaaaaa already exists/);
  assert.deepEqual(github.calls.filter((c) => c.method === "UNLABEL").map((c) => c.number), [12, 34]);
});
