import type { CompleteOptions } from "./gateway.ts";
import type { GitHub, Issue } from "./github.ts";
interface GatewayFixture { spend: ReturnType<typeof createSpend>; finds: Record<string, ReturnType<typeof finding>[]>; confirms: Record<string, unknown>; failPass?: string | ((pass: string, o: CompleteOptions) => unknown); capAfterConfirms?: number; failCheck?: (o: CompleteOptions, seen: number) => unknown; distinctFinders?: boolean }
import { test } from "vitest";
import assert from "node:assert/strict";
import { createSpend, SpendCapError } from "./gateway.ts";
import { citedFiles, confirmFiles, evidenceFound, finderPasses, runWeekly, weeklySettings } from "./weekly.ts";
import { confirmProblems, settledSeverity } from "./weekly-prompts.ts";
import { summaryBody } from "./weekly-summary.ts";
import { readState } from "./weekly-state.ts";
import { fakeGit } from "./fixtures/fake-git.ts";

const repo = "example/example-repo";
const sha = "b".repeat(40);
const RULE = '---\npaths:\n  - "apps/web/src/lib/auth/**"\n---\n# Auth\n';
const SESSION = ["export function requireSession(s) {", "  if (!s) return null;", "  return s.user;", "}", ""].join("\n");
const settings = weeklySettings({});
const checkerModel = "gemini-3.7-flash";

const files = {
  ".claude/rules/auth-onboarding.md": RULE,
  "CLAUDE.md": "# Example",
  "apps/web/src/lib/auth/session.ts": SESSION,
  "apps/web/src/lib/auth/recovery.ts": "export const recover = () => 1;\n",
};

const finding = (over = {}) => ({
  title: "A session without a factor passes",
  severity: "blocker",
  kind: "security",
  file: "apps/web/src/lib/auth/session.ts",
  line: 3,
  failing_case: "Sign in with only a password, then GET /api/security. It answers 200 instead of 401.",
  evidence: "  return s.user;",
  related_files: ["apps/web/src/lib/auth/recovery.ts"],
  ...over,
});

/**
 * A gateway that answers find calls by pass and confirm calls by finding title, recording every call. A combined call
 * (both finders on one model) gets the security findings, then the bug ones.
 */
function fakeGateway({ spend, finds, confirms, failPass, capAfterConfirms, failCheck, distinctFinders = false }: GatewayFixture) {
  const calls: (CompleteOptions & { model: string })[] = [];
  let confirmsSeen = 0;
  const models: Record<string, string> = { weekly_security: "gpt-5.6-sol", weekly_bug: distinctFinders ? "claude-opus-5" : "gpt-5.6-sol", weekly_confirm: checkerModel };
  const profilesFor = (role: string) => [models[role]!];
  const forRole = (role: string) => {
    const model = models[role]!;
    return { async completeJson(o: CompleteOptions) {
      calls.push({ ...o, model });
      const system = o.system!;
      const pass = system.startsWith("You review one area") ? (system.split("\n")[0]!.includes("security faults and bugs") ? "both" : "security")
        : system.startsWith("You hunt") ? "bug" : null;
      if (pass) {
        if (failPass === pass) throw new Error("upstream 500");
        const error = typeof failPass === "function" ? failPass(pass, o) : null;
        if (error) throw error;
        spend.settle(spend.reserve(model, 0.1), { model: model, input: 1000, output: 200, usd: 0.1, estimated: false });
        const value = { findings: pass === "both" ? [...(finds.security ?? []), ...(finds.bug ?? [])] : finds[pass] ?? [] };
        assert.deepEqual(o.validate!(value), []);
        return { value, model, profile: model };
      }
      confirmsSeen++;
      const error = failCheck?.(o, confirmsSeen);
      if (error) throw error;
      if (capAfterConfirms !== undefined && confirmsSeen > capAfterConfirms) throw new SpendCapError("cap");
      spend.settle(spend.reserve(model, 0.01), { model: model, input: 300, output: 50, usd: 0.01, estimated: false });
      const title = /"title": "([^"]+)"/.exec(o.prompt!)![1];
      return { value: confirms[title!], model, profile: model };
    } };
  };
  return { calls, profilesFor, forRole };
}

function fakeGitHub(issues: Issue[] = []) {
  const log: { issues: { title: string; body: string; labels: string[] }[]; comments: { number: number; body: string }[]; patches: { method: string; path: string; body: unknown }[]; reads: number } = { issues: [], comments: [], patches: [], reads: 0 };
  let n = 500;
  return {
    log,
    ensureLabels: async () => [],
    listIssuesWithLabel: async () => { log.reads++; return issues; },
    issuesByFingerprint: async () => new Map(),
    createIssue: async (issue: { title: string; body: string; labels: string[] }) => {
      log.issues.push(issue);
      n++;
      return { number: n, url: `https://github.com/${repo}/issues/${n}` };
    },
    comment: async (number: number, body: string) => log.comments.push({ number, body }),
    request: async (method: string, path: string, body: unknown) => log.patches.push({ method, path, body }),
  };
}

const run = (over: Omit<GatewayFixture, "spend"> & { spend?: ReturnType<typeof createSpend>; issues?: Partial<Issue>[]; settings?: typeof settings; dryRun?: boolean; git?: ReturnType<typeof fakeGit>; files?: Record<string, string> }) => {
  const spend = over.spend ?? createSpend(3);
  const gateway = fakeGateway({ spend, ...over });
  const github = fakeGitHub(over.issues as Issue[]);
  const logs: string[] = [];
  const promise = runWeekly({
    git: over.git ?? fakeGit(over.files ?? files),
    gateway,
    spend,
    github: github as unknown as GitHub,
    repo,
    area: "auth-onboarding",
    sha,
    settings: over.settings ?? settings,
    date: "2026-11-15",
    dryRun: over.dryRun ?? false,
    log: (l) => logs.push(l),
  });
  return { promise, gateway, github, logs, spend };
};

test("settings take the repo variables and refuse a cap that is not a positive number", () => {
  assert.equal(settings.maxUsd, null);
  assert.equal(weeklySettings({ REVIEW_WEEKLY_CONTEXT_TOKENS: "2000" }).contextTokens, 2000);
  assert.throws(() => weeklySettings({ REVIEW_WEEKLY_CONTEXT_TOKENS: "0" }), /whole number/);
});

test("the checker may lower a severity but never raise it, and its answer must have every field", () => {
  assert.equal(settledSeverity("blocker", "small"), "small");
  assert.equal(settledSeverity("theoretical", "blocker"), "theoretical");
  assert.equal(settledSeverity("small", "nonsense"), "small");
  assert.deepEqual(confirmProblems({ confirmed: true, reason: "r", severity: "small" }), []);
  assert.equal(confirmProblems({ confirmed: "yes", reason: "", severity: "huge" }).length, 3);
});

test("cited files are the finding's file, its related files and paths in its text, inside the repo, at most four", () => {
  const f = finding({ failing_case: "Then apps/web/src/lib/auth/mail.ts sends it, see ../etc/passwd.txt", evidence: "x" });
  assert.deepEqual(citedFiles(f, ["./apps/web/src/lib/auth/recovery.ts:12", "apps/web/src/lib/auth/session.ts"]), [
    "apps/web/src/lib/auth/session.ts",
    "apps/web/src/lib/auth/recovery.ts",
    "apps/web/src/lib/auth/mail.ts",
  ]);
});

test("evidence must be quoted from the file, line numbers allowed, invented lines refused", () => {
  assert.ok(evidenceFound("3  return s.user;", SESSION));
  assert.ok(evidenceFound("if (!s) return null;\nreturn s.user;", SESSION));
  assert.ok(!evidenceFound("if (session.twoFactor) return ok;", SESSION));
  assert.ok(!evidenceFound("", SESSION));
});

test("the flow files only confirmed findings, lists the rest with reasons in one closed summary issue", async () => {
  const finds = {
    security: [finding()],
    bug: [
      finding({ title: "Recovery count is off by one", kind: "bug", severity: "small", line: 2, evidence: "if (!s) return null;" }),
      finding({ title: "A line past the end", kind: "bug", line: 99 }),
      finding({ title: "A file that is not there", kind: "bug", file: "apps/web/src/lib/auth/ghost.ts" }),
      finding({ title: "An invented quote", kind: "bug", evidence: "if (user.isAdmin) skipFactor();" }),
    ],
  };
  const confirms = {
    "A session without a factor passes": { confirmed: true, reason: "Line 2 only checks the session exists \u2014 not its factor.", severity: "small" },
    "Recovery count is off by one": { confirmed: false, reason: "Line 2 returns before any count is read.", severity: "small" },
  };
  const { promise, gateway, github } = run({ finds, confirms });
  const result = await promise;

  const confirmCalls = gateway.calls.filter((c) => c.system!.startsWith("You check one finding"));
  assert.equal(confirmCalls.length, 2);
  const securityCheck = confirmCalls.find((c) => c.prompt!.includes("A session without a factor passes"));
  assert.equal(securityCheck!.model, checkerModel);
  assert.match(securityCheck!.prompt!, /=== apps\/web\/src\/lib\/auth\/session\.ts \(4 lines\) ===/);
  assert.match(securityCheck!.prompt!, /=== apps\/web\/src\/lib\/auth\/recovery\.ts/);
  assert.equal(confirmCalls.find((c) => c.prompt!.includes("off by one"))!.model, checkerModel);

  assert.equal(result.confirmed.length, 1);
  assert.equal(result.confirmed[0]!.finding.severity, "small");
  assert.deepEqual(
    result.dropped.map((d) => d.reason),
    [
      "apps/web/src/lib/auth/session.ts has 4 lines at bbbbbbb, so line 99 is past its end",
      "apps/web/src/lib/auth/ghost.ts does not exist at bbbbbbb",
      "the quoted evidence is not in apps/web/src/lib/auth/session.ts",
    ],
  );

  const [filed, summary] = github.log.issues;
  assert.equal(github.log.issues.length, 2);
  assert.equal(filed!.title, "A session without a factor passes");
  assert.ok(filed!.labels.includes("severity: small"));
  assert.equal(summary!.title, "Weekly review: auth-onboarding (2026-11-15)");
  assert.deepEqual(summary!.labels, ["codehawk", "info"]);
  assert.match(summary!.body, /- #501 A session without a factor passes/);
  assert.match(summary!.body, /### Not confirmed\n\n- Recovery count is off by one, \[`apps\/web\/src\/lib\/auth\/session\.ts` line 2\]\([^)]+#L2\)\. Found by gpt-5\.6-sol, checked by gemini-3\.7-flash: Line 2 returns before any count is read\./);
  assert.match(summary!.body, /### Dropped before checking/);
  assert.match(summary!.body, /\| Step \| Count \|\n\| --- \| --- \|/);
  assert.match(summary!.body, /\| Find pass \(gpt-5\.6-sol\) \| 5 found \(1 security, 4 bug\), 1 of 1 batches \|/);
  assert.match(summary!.body, /\| gpt-5\.6-sol \| 1 \|/);
  assert.match(summary!.body, /Model spend \$0\.1200 of the \$3 cap\./);
  assert.ok(!/[\u2013\u2014]/.test(summary!.body));
  assert.deepEqual(github.log.patches, [{ method: "PATCH", path: `/repos/${repo}/issues/502`, body: { state: "closed", state_reason: "completed" } }]);
  assert.equal(result.failed, false);
});

test("a dry run calls the models but posts nothing, and prints the findings, the issues and the summary", async () => {
  const { promise, github, logs } = run({
    dryRun: true,
    finds: { security: [finding()] },
    confirms: { "A session without a factor passes": { confirmed: true, reason: "Line 2.", severity: "blocker" } },
  });
  const result = await promise;
  assert.equal(github.log.issues.length + github.log.comments.length + github.log.patches.length, 0);
  const out = logs.join("\n");
  assert.match(out, /\[security \/ gpt-5\.6-sol\] CONFIRMED: A session without a factor passes/);
  assert.match(out, /Would file: A session without a factor passes/);
  assert.match(out, /Would post the summary issue "Weekly review: auth-onboarding \(2026-11-15\)"/);
  assert.match(result.body, /This was a dry run, so nothing was filed\./);
});

test("when the spend cap is reached the remaining findings are listed as not checked, never filed", async () => {
  const finds = { security: [finding(), finding({ title: "Second one" }), finding({ title: "Third one" })] };
  const confirms = { "A session without a factor passes": { confirmed: true, reason: "Line 2.", severity: "blocker" } };
  const { promise, github } = run({ finds, confirms, capAfterConfirms: 1 });
  const result = await promise;
  assert.equal(result.confirmed.length, 1);
  assert.deepEqual(
    result.unchecked.map((u) => [u.finding.title, u.reason]),
    [
      ["Second one", "the run's spend cap was reached"],
      ["Third one", "the run's spend cap was reached"],
    ],
  );
  assert.equal(github.log.issues.length, 2);
  assert.match(github.log.issues[1]!.body, /### Not checked\n\n- Second one/);
  // The batch's findings were not all checked, so its files stay still to review instead of counting as reviewed.
  assert.equal(result.coverage.reviewedNow, 0);
  assert.deepEqual([...result.coverage.pending].sort(), ["apps/web/src/lib/auth/recovery.ts", "apps/web/src/lib/auth/session.ts"]);
});

test("the cap is real: a run that cannot afford a call stops instead of passing it", async () => {
  const { promise } = run({ spend: createSpend(0.05), finds: { security: [finding()] }, confirms: {} });
  const result = await promise;
  assert.ok(result.passes.every((p) => p.error && p.capped));
  assert.equal(result.failed, true);
});

test("with two finder models a failed pass is named in the summary, the other pass still runs and the run is marked failed", async () => {
  const { promise, github } = run({
    distinctFinders: true,
    failPass: "bug",
    finds: { security: [] },
    confirms: {},
  });
  const result = await promise;
  assert.equal(result.failed, true);
  assert.match(github.log.issues[0]!.body, /Bug pass \| failed: upstream 500/);
  assert.match(github.log.issues[0]!.body, /Security pass \(gpt-5\.6-sol\) \| 0 found, 1 of 1 batches/);
  assert.equal(result.coverage.pending.length, 2);
});

test("a failed combined find call is named in the summary and its files stay to review", async () => {
  const { promise, github } = run({ failPass: "both", finds: {}, confirms: {} });
  const result = await promise;
  assert.equal(result.failed, true);
  assert.match(github.log.issues[0]!.body, /Find pass \| failed: upstream 500/);
  assert.equal(result.coverage.pending.length, 2);
});

const summaryOptions = {
  repo,
  area: "ml",
  sha,
  date: "2026-11-15",
  coverage: { total: 1, reviewedNow: 1, earlier: 0, pending: [], unreadable: new Set<string>(), excluded: 0, resumedFrom: null },
  batchCount: 0,
  passes: [],
  confirmed: [],
  unconfirmed: [],
  dropped: [],
  unchecked: [],
  filing: null,
} satisfies Omit<Parameters<typeof summaryBody>[0], "spend">;

test("weekly spend with inference uses one profile table and keeps the selections", () => {
  const spend = createSpend(3);
  spend.settle(spend.reserve("a", 0.1), { role: "weekly_bug", profile: "finder", connection: "primary", model: "a", input: 20, output: 5, usd: 0.01 });
  spend.settle(spend.reserve("a", 0.1), { role: "weekly_confirm", profile: "checker", connection: "secondary", model: "a", input: 4, output: 2, usd: 0.0018, estimated: true });
  const body = summaryBody({ ...summaryOptions, spend });
  assert.equal(body.split("### Spend\n\n")[1], [
    "| Profile | Connection | Model | Calls | Tokens in | Tokens out | USD |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: |",
    "| finder | primary | a | 1 | 20 | 5 | 0.0100 |",
    "| checker | secondary | a | 1 | 4 | 2 | 0.0018 (part estimated) |",
    "",
    "Model spend $0.0118 of the $3 cap.",
    "",
    "Inference selections: weekly_bug: finder (primary, a), weekly_confirm: checker (secondary, a).",
  ].join("\n"));
});

test("a cap failure and a failure on the fallback itself do not retry", async () => {
  for (const error of [new SpendCapError("cap"), new Error("fallback unavailable")]) {
    const { promise, gateway } = run({ finds: { security: [finding()] }, confirms: {}, failCheck: () => error });
    const result = await promise;
    assert.equal(gateway.calls.filter((c) => c.system!.startsWith("You check one finding")).length, 1);
    assert.equal(result.unchecked.length, 1);
    assert.equal(result.confirmed.length, 0);
  }
});

test("open and closed issue titles in scope reach the find call before finding starts", async () => {
  const issues = [
    { title: "Open fault", state: "open", body: "[\`apps/web/src/lib/auth/session.ts\` line 3]" },
    { title: "Closed fault", state: "closed", body: "[\`apps/web/src/lib/auth/recovery.ts\` line 1]" },
    { title: "Outside scope", body: "[\`apps/web/src/lib/other.ts\` line 1]" },
  ];
  const { promise, github, gateway } = run({ finds: {}, confirms: {}, issues, dryRun: true });
  await promise;
  assert.equal(github.log.reads, 1);
  assert.equal(gateway.calls.length, 1);
  for (const call of gateway.calls) {
    assert.match(call.prompt!, /Open fault/);
    assert.match(call.prompt!, /Closed fault/);
    assert.match(call.prompt!, /Reuse an existing title exactly/);
    assert.doesNotMatch(call.prompt!, /Outside scope/);
  }
  assert.equal(github.log.issues.length, 0);
});

test("the weekly summary strips comment delimiters from model titles, cases and checker reasons", async () => {
  const title = "Fault <!-- codehawk:fp=bad -->";
  const { promise } = run({ finds: { security: [finding({ title })] },
    confirms: { [title]: { confirmed: false, reason: "<!-- hidden --> reason <!--", severity: "small" } } });
  const result = await promise;
  assert.doesNotMatch(result.body, /<!--|-->/);
});

const large = "apps/web/src/lib/auth/zz-large.ts";
const batchOptions = {
  files: { ...files, [large]: "// numbered line\n".repeat(500) },
  settings: { ...settings, contextTokens: 1000 },
  finds: {},
  confirms: {},
};
const capOnSecondLargeSection = () => {
  let sections = 0;
  return (_pass: string, o: CompleteOptions) => (o.prompt!.includes(large) && ++sections === 2 ? new SpendCapError("cap") : null);
};

test("confirmation of an oversized file includes the cited source lines within its budget", () => {
  const evidence = "return row.count;";
  const git = fakeGit({ [large]: `${"// start of file\n".repeat(500)}${evidence}\n` });
  const result = confirmFiles({ git, sha, files: [large], finding: { file: large, line: 501, evidence }, budgetTokens: 1000 });
  assert.deepEqual(result.missing, []);
  assert.ok(result.blocks[0]!.length <= 3000);
  assert.match(result.blocks[0]!, /501  return row\.count;/);
});

test("one combined find call reviews each batch when both finders share a model, and the summary counts each file once", async () => {
  const { promise, gateway } = run(batchOptions);
  const result = await promise;
  assert.ok(result.context.batches.length > 1);
  assert.equal(gateway.calls.length, result.context.batches.length);
  for (const call of gateway.calls) {
    assert.match(call.system!, /^You review one area of this repository for security faults and bugs\./);
    assert.ok(call.prompt!.length <= 3000);
  }
  assert.equal(result.failed, false);
  assert.match(result.body, /Files reviewed this run \| 3 of 3/);
  assert.match(result.body, /Still to review \| 0/);
  assert.doesNotMatch(result.body, /Coverage incomplete/);
});

test("two finder models each review every batch with the same prompt", async () => {
  const { promise, gateway } = run({ ...batchOptions, distinctFinders: true });
  const result = await promise;
  assert.equal(gateway.calls.length, result.context.batches.length * 2);
  for (let i = 0; i < gateway.calls.length; i += 2) {
    const [security, bug] = gateway.calls.slice(i, i + 2);
    assert.match(security!.system!, /^You review one area of this repository for security faults\./);
    assert.match(bug!.system!, /^You hunt/);
    assert.equal(security!.prompt, bug!.prompt);
  }
  assert.match(result.body, /Files reviewed this run \| 3 of 3/);
});

test("with trusted inference the finders are combined only when both roles resolve to the same profile chain", () => {
  const client = (chains: Record<string, string[]>) => ({ forRole: () => ({}), profilesFor: (role: string) => chains[role]!, completeJson: async () => ({ value: {} }) }) as unknown as Parameters<typeof finderPasses>[0];
  assert.deepEqual(finderPasses(client({ weekly_security: ["a", "b"], weekly_bug: ["a", "b"] })).map((p) => [p.kind, p.role]), [["both", "weekly_security"]]);
  assert.deepEqual(finderPasses(client({ weekly_security: ["a"], weekly_bug: ["a", "b"] })).map((p) => [p.kind, p.role]),
    [["security", "weekly_security"], ["bug", "weekly_bug"]]);
});

test("a spend cap stops later batches, a partly reviewed file stays to review, and that alone is not a failure", async () => {
  const { promise, gateway, github } = run({ ...batchOptions, failPass: capOnSecondLargeSection() });
  const result = await promise;
  assert.equal(result.failed, false);
  assert.deepEqual(result.coverage.pending, [large]);
  assert.ok(gateway.calls.length < result.context.batches.length);
  assert.match(result.body, /Files reviewed this run \| 2 of 3/);
  assert.match(result.body, /Still to review \| 1/);
  assert.match(result.body, /\*\*Coverage incomplete\.\*\* 1 files are still to review\. The next review of this area starts with them\./);
  assert.match(result.body, /The run's spend cap stopped further review calls\./);
  assert.match(result.body, /first failure: cap/);
  const state = readState(github.log.issues.at(-1)!.body)!;
  assert.deepEqual([state.area, state.sha, state.pending], ["auth-onboarding", sha, [large]]);
});

test("the next run of an area starts with the files the last one did not reach, then files changed since", async () => {
  const first = run({ ...batchOptions, failPass: capOnSecondLargeSection() });
  await first.promise;
  const recorded = first.github.log.issues.at(-1)!;
  const issues = [{ number: 502, user: { type: "Bot" }, title: recorded.title, body: recorded.body }] as unknown as Partial<Issue>[];
  const later = { ...batchOptions.files, "apps/web/src/lib/auth/recovery.ts": "export const recover = () => 2;\n" };
  const second = run({ ...batchOptions, issues, git: fakeGit(later, { between: ["apps/web/src/lib/auth/recovery.ts"] }) });
  const result = await second.promise;
  assert.deepEqual(result.context.todo, ["apps/web/src/lib/auth/recovery.ts", large]);
  assert.deepEqual(result.context.files.slice(0, 2), ["apps/web/src/lib/auth/recovery.ts", large]);
  assert.match(second.gateway.calls[0]!.prompt!, /=== apps\/web\/src\/lib\/auth\/recovery\.ts/);
  assert.deepEqual(result.coverage.pending, []);
  assert.equal(result.failed, false);
  assert.match(result.body, /This run continued from the review at bbbbbbb/);
  assert.match(result.body, /Files reviewed this run \| 3 of 3/);
  assert.deepEqual(readState(second.github.log.issues.at(-1)!.body)!.pending, []);
});

test("a record whose commit is not in the checkout, or from a person's issue, starts the area over", async () => {
  const first = run({ ...batchOptions, failPass: capOnSecondLargeSection() });
  await first.promise;
  const { body } = first.github.log.issues.at(-1)!;
  const cases: [string, string[] | null][] = [["Bot", null], ["User", []]];
  for (const [type, between] of cases) {
    const issues = [{ number: 9, user: { type }, body }] as unknown as Partial<Issue>[];
    const again = run({ ...batchOptions, issues, git: fakeGit(batchOptions.files, { between }) });
    const result = await again.promise;
    assert.equal(result.context.todo.length, 3);
    assert.doesNotMatch(result.body, /continued from/);
  }
});

test("an area with nothing left to review spends its run re-reviewing unchanged files, and that is not a failure", async () => {
  const first = run(batchOptions);
  await first.promise;
  const issues = [{ number: 9, user: { type: "Bot" }, body: first.github.log.issues.at(-1)!.body }] as unknown as Partial<Issue>[];
  let calls = 0;
  const again = run({ ...batchOptions, issues, git: fakeGit(batchOptions.files, { between: [] }), failPass: () => (++calls === 2 ? new SpendCapError("cap") : null) });
  const result = await again.promise;
  assert.deepEqual(result.context.todo, []);
  assert.equal(result.failed, false);
  assert.deepEqual(result.coverage.pending, []);
  assert.ok(result.coverage.earlier > 0);
  assert.match(result.body, /Reviewed earlier, unchanged since \| [1-9]/);
});

test("data files and the configured exclusions never reach the finder and are counted apart", async () => {
  const withData = { ...files, "apps/web/src/lib/auth/users.csv": "id,email\n1,a@example.test\n", "apps/web/src/lib/auth/cases.jsonl": "{}\n",
    "apps/web/src/lib/auth/meta/0001_snapshot.json": "{}\n" };
  const { promise, gateway } = run({ files: withData, finds: {}, confirms: {}, settings: { ...settings, excludePaths: ["apps/web/src/lib/auth/meta/**"] } });
  const result = await promise;
  assert.equal(result.context.excluded.length, 3);
  assert.doesNotMatch(gateway.calls[0]!.prompt!, /users\.csv|cases\.jsonl|0001_snapshot/);
  assert.match(result.body, /Left out as data \| 3/);
  assert.match(result.body, /Files reviewed this run \| 2 of 2/);
});
