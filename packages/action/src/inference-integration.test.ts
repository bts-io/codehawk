import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSpend } from "./gateway.ts";
import { resolveConfig } from "./config.ts";
import { createInference } from "./inference.ts";
import { parseSettings, settingsToInference } from "./settings.ts";
import { reviewAndSummarise } from "./pr-review.ts";
import { replyToComment } from "./pr-reply.ts";
import { runWeekly, weeklySettings, GATEWAY_OPTIONS } from "./weekly.ts";
import { issueSpend, fixIssue } from "./fix-issues.ts";
import { planFlows, runFlow } from "./flows-run.ts";
import { fakeGit } from "./fixtures/fake-git.ts";
import { fixture as pullFixture } from "./fixtures/since-review.ts";
import { config, fixture, answer, generateAnswer, messagesAnswer, metadata, recorder, response } from "../../../test/fixtures/inference.ts";

test("weekly preserves its five-minute timeout and one retry", () => {
  assert.deepEqual(GATEWAY_OPTIONS, { timeoutMs: 300000, retries: 1 });
});

test("independent confirmation excludes profile aliases and the same model on another connection", async () => {
  const raw = config();
  raw.profiles.alias = { ...raw.profiles.primary! };
  raw.roles.weekly_confirm = { profile: "primary", fallbacks: ["alias", "gateway", "generate", "messages"] };
  const f = await fixture({ raw });
  assert.deepEqual(f.client.profilesFor("weekly_confirm", { excludeProfiles: ["primary"] }), ["generate", "messages"]);
  assert.throws(() => f.client.profilesFor("weekly_confirm", { excludeProfiles: ["missing"] }), f.InferenceConfigError);
});

test("a simple default profile never confirms itself even with another connection alias", async () => {
  const raw = config(); raw.roles.weekly_confirm = { profile: "primary", fallbacks: ["gateway"] };
  const f = await fixture({ raw });
  await assert.rejects(f.client.completeJson({ role: "weekly_confirm", excludeProfiles: ["primary"], prompt: "check" }), f.IndependentConfirmationError);
  assert.equal(f.calls.length, 0);
});

test("confirmation fallback keeps finder exclusions after the first checker fails", async () => {
  const raw = config(); raw.roles.weekly_confirm = { profile: "generate", fallbacks: ["primary", "gateway", "messages"] };
  const f = await fixture({ raw, responses: [response({}, 503), response({ content: [{ type: "text", text: '{"confirmed":true}' }], usage: { input_tokens: 1, output_tokens: 1 } })] });
  const out = await f.client.completeJson({ role: "weekly_confirm", excludeProfiles: ["primary"], prompt: "check" });
  assert.equal(out!.profile, "messages");
  assert.deepEqual(f.calls.map((c) => new URL(c.url).hostname), ["generativelanguage.googleapis.com", "api.anthropic.com"]);
});

test("bound confirmation snapshots exclusions and refuses per-call role or exclusion overrides", async () => {
  const raw = config(); raw.roles.weekly_confirm = { profile: "primary", fallbacks: ["generate"] };
  const f = await fixture({ raw, responses: [generateAnswer('{"confirmed":false}')] });
  const excludeProfiles = ["primary"];
  const bound = f.client.forRole("weekly_confirm", { excludeProfiles });
  excludeProfiles.length = 0;
  for (const extra of [{ role: "pr_review" }, { excludeProfiles: [] }]) {
    await assert.rejects(bound.completeJson({ prompt: "check", ...extra }), f.InferenceConfigError);
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await bound.completeJson({ prompt: "check" }))!.profile, "generate");
});

const source = (file: string|{ toString: () => string; }|undefined) => readFileSync(new URL((file as string).replace(/\.mjs$/, ".ts"), import.meta.url), "utf8");
for (const [file, roles] of [
  ["./pr-review.mjs", ["pr_review"]], ["./pr-summary.mjs", ["pr_summary"]], ["./pr-reply.mjs", ["pr_reply"]],
  ["./weekly.mjs", ["weekly_security", "weekly_bug", "weekly_confirm"]], ["./fix-issues.mjs", ["fix_issues"]],
  ["./flows-run.mjs", ["flows_plan", "flows_driver"]],
] as const) test(`${file} binds the live call sites to their trusted roles`, () => {
  const text = source(file);
  for (const role of roles!) assert.match(text, new RegExp(`(?:forRole(?:\\?\\.)?\\(\\s*["']${role}["']|role:\\s*["']${role}["'])`));
});

for (const file of ["./pr-review.mjs", "./weekly.mjs", "./fix-issues.mjs", "./flows.mjs"]) test(`${file} constructs trusted inference at the entrypoint`, () => {
  const text = source(file);
  assert.match(text, /createInference/); assert.match(text, /resolveSetup/);
  assert.doesNotMatch(text, /createGateway\s*\(/);
});

test("one real PR review uses distinct review and summary profiles on the same ledger", async () => {
  const raw = config(); raw.roles.pr_summary = { profile: "generate" };
  const summary = { confidence: 5, confidence_reason: "Evidence is limited.", impact: "low", impact_reason: "Small change.", summary: "Updates two files.", changes: [], files: [], diagram: "" };
  const f = await fixture({ raw, responses: [answer('{"findings":[]}'), generateAnswer(JSON.stringify(summary))] });
  const pull = pullFixture();
  await reviewAndSummarise({ ...pull.base, gateway: f.client, spend: f.spend });
  assert.deepEqual(f.spend.calls.map((c) => [c.role, c.profile]), [["pr_review", "primary"], ["pr_summary", "generate"]]);
  assert.equal(pull.summaryBodies.length, 1);
  assert.equal(f.calls.length, 2);
});

test("a reply uses its own profile even when its legacy model argument names the review model", async () => {
  const raw = config(); raw.roles.pr_reply = { profile: "messages" };
  const f = await fixture({ raw, responses: [response({ content: [{ type: "text", text: '{"answer":"The change adds one check."}' }], usage: { input_tokens: 10, output_tokens: 5 } })] });
  const repo = "example/repository"; const posts: unknown[][] = [];
  const github = { request: async (_method: string, path: string) => {
    if (path.endsWith("/permission")) return { data: { permission: "write" } };
    if (path.endsWith("/pulls/42")) return { data: { title: "A change", body: "", head: { repo: { full_name: repo } } } };
    if (path.includes("/comments?")) return { data: [] };
    assert.fail(`Unexpected GitHub request ${path}`);
  }, comment: async (...args: unknown[]) => { posts.push(args); return { id: 1 }; } };
  const event = { issue: { number: 42, pull_request: {} }, comment: { id: 1, body: "@codehawk-app explain this", user: { type: "User", login: "writer" } } };
  const out = await replyToComment({ github: github as unknown as Parameters<typeof replyToComment>[0]["github"], gateway: f.client, spend: f.spend, repo, eventName: "issue_comment", event,
    botLogin: "codehawk-app[bot]", log: () => {} });
  assert.equal(out.replied, true); assert.equal(posts.length, 1);
  assert.equal(f.spend.calls[0]!.role, "pr_reply"); assert.equal(f.spend.calls[0]!.profile, "messages");
});

test("flow planning and driving use separate profiles without starting a browser", async () => {
  const raw = config(); raw.roles.flows_plan = { profile: "generate" }; raw.roles.flows_driver = { profile: "compatible" };
  const flow = { name: "Overview", user: "owner", start: "/app", steps: ["Check the heading"] };
  const picked = [flow, { ...flow, name: "Second" }, { ...flow, name: "Third" }];
  const f = await fixture({ raw, responses: [generateAnswer(JSON.stringify({ flows: picked })), answer('{"step":1,"action":"done"}')] });
  const planned = await planFlows({ gateway: f.client, library: { about: "App", users: { owner: {} }, flows: [flow] }, files: [{ filename: "a.ts", patch: "+x" }] });
  assert.equal(planned.planned, true); assert.equal(planned.flows.length, 3);
  const page = { url: () => "http://app.test/app", title: async () => "Overview", locator: () => ({ ariaSnapshot: async () => "heading Overview" }) };
  assert.equal((await runFlow({ page: page as unknown as import("./browser-types.ts").FlowPage, flow, gateway: f.client, baseUrl: "http://app.test" }!)).status, "passed");
  assert.deepEqual(f.spend.calls.map((c) => [c.role, c.profile]), [["flows_plan", "generate"], ["flows_driver", "compatible"]]);
});

test("issue fixing selects its dedicated profile before any repository command", async () => {
  const raw = config(); raw.roles.fix_issues = { profile: "generate" };
  const f = await fixture({ raw, responses: [generateAnswer('{"cannot_fix":"The report does not identify a fault."}')] });
  const out = await fixIssue({ issue: { number: 1, title: "Check this", body: "No cited files." }, gateway: f.client, settings: resolveConfig().fix_issues,
    tree: { read: () => null } as unknown as Parameters<typeof fixIssue>[0]["tree"], exec: async () => assert.fail("No repository command is needed"), env: {}, cwd: "/workspace/app" });
  assert.equal(out.status, "failed"); assert.match(out.reason, /does not identify/);
  assert.equal(f.spend.calls.length, 1); assert.equal(f.spend.calls[0]!.role, "fix_issues"); assert.equal(f.spend.calls[0]!.profile, "generate");
});

const weeklyFinding = { title: "Missing session guard", severity: "small", kind: "security", file: "apps/auth/session.ts", line: 2,
  failing_case: "A missing session reaches the user property.", evidence: "return session.user;" };

function weeklyFixture(gateway: Awaited<ReturnType<typeof fixture>>["client"], { dryRun = true } = {}) {
  const { file } = weeklyFinding;
  const files = { ".claude/rules/auth.md": '---\npaths:\n  - "apps/auth/**"\n---\n# Auth\n', [file]: "export function user(session) {\nreturn session.user;\n}\n" };
  const issues: { title: string; body: string }[] = [];
  const logs: string[] = [];
  const github = {
    listIssuesWithLabel: async () => [],
    ensureLabels: async () => [],
    issuesByFingerprint: async () => new Map(),
    createIssue: async (issue: { title: string; body: string }) => {
      issues.push(issue);
      return { number: issues.length, url: `https://github.com/example/repository/issues/${issues.length}` };
    },
    request: async () => {},
  };
  return { finding: weeklyFinding, issues, logs, run: () => runWeekly({ git: fakeGit(files), gateway, spend: gateway.spend, github: github as unknown as Parameters<typeof runWeekly>[0]["github"],
    repo: "example/repository", area: "auth", sha: "b".repeat(40), settings: weeklySettings({}), date: "2026-11-21", dryRun, log: (line) => logs.push(line) }) };
}

test("weekly records the actual finder fallback and never sends it to its own confirmer", async () => {
  const raw = config();
  raw.roles.weekly_security = { profile: "primary", fallbacks: ["generate"] };
  raw.roles.weekly_bug = { profile: "primary" };
  raw.roles.weekly_confirm = { profile: "generate", fallbacks: ["gateway"] };
  let finding: { title: string; severity: string; kind: string; file: string; line: number; failing_case: string; evidence: string; };
  const f = await fixture({ raw, responses: [
    response({}, 503), answer('{"findings":[]}'), () => generateAnswer(JSON.stringify({ findings: [finding] })),
    answer('{"confirmed":true,"reason":"The session is not checked.","severity":"small"}'),
  ] });
  const weekly = weeklyFixture(f.client); finding = weekly.finding;
  const result = await weekly.run();
  assert.equal(result.confirmed.length, 1);
  assert.equal(result.confirmed[0]!.foundByProfile, "generate");
  assert.equal(result.confirmed[0]!.checkedByProfile, "gateway");
  assert.equal(f.spend.calls.at(-1)!.role, "weekly_confirm");
  assert.match(result.body, /\| Profile \| Connection \| Model \| Calls \| Tokens in \| Tokens out \| USD \|/);
  assert.match(result.body, /\| generate \| generate \|/);
  assert.match(result.body, /\| gateway \| gateway \|/);
});

test("weekly records the independent checker that answers after the first checker fails", async () => {
  const { config: routes } = settingsToInference(parseSettings({
    provider: "openai",
    model: "finder-model",
    jobs: {
      weekly_confirm: {
        provider: "google",
        model: "first-checker",
        fallbacks: [
          { provider: "openai", model: "finder-model" },
          { provider: "anthropic", model: "second-checker" },
        ],
      },
    },
  }));
  const spend = createSpend(3);
  const { calls, fetch } = recorder([
    answer(JSON.stringify({ findings: [weeklyFinding] })),
    response({}, 503),
    messagesAnswer('{"confirmed":true,"reason":"The session is not checked.","severity":"small"}'),
  ]);
  const gateway = createInference({
    config: routes, metadata, spend, fetch, retries: 0,
    env: { CODEHAWK_OPENAI_API_KEY: "fixture-finder", CODEHAWK_GOOGLE_API_KEY: "fixture-first-checker", CODEHAWK_ANTHROPIC_API_KEY: "fixture-second-checker" },
  });
  const result = await weeklyFixture(gateway).run();

  assert.deepEqual(calls.map(({ url }) => new URL(url).hostname),
    ["api.openai.com", "generativelanguage.googleapis.com", "api.anthropic.com"]);
  assert.equal(result.failed, false);
  assert.equal(result.confirmed.length, 1);
  assert.equal(result.confirmed[0]!.checkedBy, "second-checker");
  assert.equal(result.confirmed[0]!.checkedByProfile, "weekly_confirm_fallback_2");
  assert.deepEqual(spend.calls.filter(({ role }) => role === "weekly_confirm").map(({ profile }) => profile),
    ["weekly_confirm_fallback_2"]);
  assert.match(result.body, /weekly_confirm: weekly_confirm_fallback_2 \(anthropic, second-checker\)/);
});

test("weekly lists a finding unchecked when no independent profile exists, without a checker call", async () => {
  const spend = createSpend(10);
  const raw = config(); raw.roles.weekly_security = { profile: "generate" }; raw.roles.weekly_confirm = { profile: "generate" };
  let finding: { title: string; severity: string; kind: string; file: string; line: number; failing_case: string; evidence: string; };
  const f = await fixture({ raw, spend, responses: [() => generateAnswer(JSON.stringify({ findings: [finding] })), answer('{"findings":[]}')] });
  const weekly = weeklyFixture(f.client); finding = weekly.finding;
  const result = await weekly.run();
  assert.equal(result.confirmed.length, 0); assert.equal(result.unchecked.length, 1);
  assert.match(result.unchecked[0]!.reason!, /independen|different model/i);
  assert.equal(f.calls.length, 2);
});

test("a weekly review with one model passes and posts only a summary with checker setup instructions", async () => {
  const raw = config();
  raw.connections = { direct: raw.connections.direct! };
  raw.profiles = { primary: raw.profiles.primary! };
  const responses = [answer(JSON.stringify({ findings: [weeklyFinding, { ...weeklyFinding, title: "Another missing guard" }] }))];
  const f = await fixture({ raw, responses });
  const weekly = weeklyFixture(f.client, { dryRun: false });
  const result = await weekly.run();
  assert.equal(result.failed, false);
  assert.equal(result.unchecked.length, 2);
  assert.deepEqual(result.filing?.filed, []);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(weekly.issues.map((issue) => issue.title), [result.title]);
  const body = weekly.issues[0]!.body;
  assert.match(body, /### A second model checks each finding\n\nWeekly findings are filed only after a second, different model checks them\./);
  assert.match(body, /No different model is configured/);
  assert.match(body, /\.github\/codehawk\.json/);
  assert.match(body, /"jobs": \{ "weekly_confirm": \{ "model": "a-different-model" \} \}/);
  assert.match(body, /forward its secret/);
  assert.match(body, /### Not checked\n\n- Missing session guard[^\n]*\n- Another missing guard/);
  assert.equal(weekly.logs.filter((line) => line.includes("No different model is configured")).length, 1);
});

test("weekly still fails when a configured checker cannot complete its call or returns a bad answer", async () => {
  for (const checkerResponses of [[new Error("checker unavailable")], [generateAnswer('{"confirmed":true}'), generateAnswer('{"confirmed":true}')]]) {
    const raw = config();
    raw.roles.weekly_confirm = { profile: "generate" };
    const f = await fixture({ raw, responses: [answer(JSON.stringify({ findings: [weeklyFinding] })), ...checkerResponses] });
    const weekly = weeklyFixture(f.client);
    const result = await weekly.run();
    assert.equal(f.calls.length, 1 + checkerResponses.length);
    assert.equal(result.failed, true);
    assert.equal(result.unchecked.length, 1);
    assert.doesNotMatch(result.body, /No different model is configured/);
  }
});

for (const scope of ["issue", "run"]) test(`fallback respects the nested ${scope} cap without losing either ledger`, async () => {
  const ceiling = (1 * 0.2 + 100 * 1.2) / 1e6;
  const shared = createSpend(scope === "run" ? ceiling : 1);
  const nested = issueSpend(shared, scope === "issue" ? ceiling : 1);
  const raw = config(); raw.roles.fix_issues = { profile: "primary", fallbacks: ["messages"] };
  const f = await fixture({ raw, spend: nested, responses: [new TypeError("uncertain delivery")] });
  await assert.rejects(f.client.complete({ role: "fix_issues", prompt: "abc", maxTokens: 100 }), (e: unknown) => (e as Error).name === "SpendCapError" && (e as Error & {scope: string}).scope === scope);
  assert.equal(f.calls.length, 1); assert.equal(shared.spent(), ceiling); assert.equal(nested.spent(), ceiling);
  assert.equal(shared.calls.length, 1); assert.equal(nested.calls.length, 1);
  const probe = nested.reserve("probe", 0); nested.settle(probe, null);
});

test("weekly makes one find call per batch when both finder roles resolve to the same profile chain", async () => {
  const raw = config(); raw.roles.weekly_security = { profile: "primary" }; raw.roles.weekly_bug = { profile: "primary" };
  raw.roles.weekly_confirm = { profile: "generate" };
  const f = await fixture({ raw, responses: [answer('{"findings":[]}')] });
  const result = await weeklyFixture(f.client).run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.spend.calls[0]!.role, "weekly_security");
  assert.equal(result.passes.length, 1);
  assert.equal(result.passes[0]!.kind, "both");
  assert.equal(result.failed, false);
});
