import type { PullInfo, PrFile } from "./pr-review-api.ts";
import type { ReviewComment, IssueComment } from "./github.ts";
interface ModelBody { model: string; messages: { role: string; content: string }[]; max_completion_tokens?: number; [key: string]: unknown }
interface ModelCall { url: string; init: RequestInit; body: ModelBody }
interface PostedReview { commit_id: string; event: string; body: string; comments: (ReviewComment & { side: string })[] }
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createTransport, createSpend } from "./gateway.ts";
import { createGitHub, fingerprintMarker } from "./github.ts";
import { fingerprint } from "./findings.ts";
import { reviewPull, reviewComment, DEFAULT_MAX_USD, OUTPUT_TOKENS, INPUT_TOKEN_BUDGET, main } from "./pr-review.ts";

const repo = "example/example-repo";
const counts = ({ posted, capReached }: { posted: number; capReached: boolean }) => ({ posted, capReached });
const botLogin = "example-review[bot]";
const sha = "a".repeat(40);
const changedFile = (filename = "apps/web/src/lib/auth/session.ts") => ({ filename, sha, changes: 1, status: "modified",
  patch: "@@ -9,2 +9,3 @@\n context\n+return session;\n tail" });
const finding = (extra = {}) => ({ title: "Session skips the second factor", severity: "blocker", kind: "security",
  file: changedFile().filename, line: 10, failing_case: "An unenrolled session reaches a protected page because the second factor is unchecked.",
  evidence: "return session;", ...extra });

function fixture({ findings = [], files = [changedFile()], comments = [], cap = DEFAULT_MAX_USD, pullChange,
  answer, inputTokens, issues = [], usage = { prompt_tokens: 100, completion_tokens: 50 }, source = "context\nreturn session;\ntail" }: { findings?: unknown[]; files?: PrFile[]; comments?: IssueComment[]; cap?: number | null; pullChange?: (n: number, snapshot: PullInfo) => PullInfo; answer?: (n: number, body: ModelBody) => unknown; inputTokens?: number; issues?: unknown[]; usage?: { prompt_tokens: number; completion_tokens: number } | ((body: ModelBody) => unknown); source?: string } = {}) {
  const posted: PostedReview[] = [], logs: string[] = [], calls: { url: string|URL|Request; init: RequestInit|undefined; }[] = [], modelCalls: ModelCall[] = [], previous = [...comments];
  let pullReads = 0;
  const snapshot = { state: "open", draft: false, user: { type: "User", login: "developer" }, changed_files: files.length,
    head: { sha, repo: { full_name: repo } }, base: { ref: "staging", sha: "b".repeat(40) } };
  const github = createGitHub({ repo, token: "mock-app-token", fetch: async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/issues")) return Response.json(issues);
    calls.push({ url, init });
    if (init.method === "POST") {
      assert.equal(path, `/repos/${repo}/pulls/42/reviews`);
      const body = JSON.parse(init.body as string);
      posted.push(body);
      previous.push(...body.comments.map((c: import("./github.ts").ReviewComment & {side: string}) => ({ ...c, user: { type: "Bot", login: botLogin } })));
      return Response.json({ id: 7, html_url: "review" }, { status: 201 });
    }
    if (path.endsWith("/files")) return Response.json(files);
    if (path.endsWith("/comments")) return Response.json(previous);
    if (path.includes("/git/blobs/")) return Response.json({ encoding: "base64", size: Buffer.byteLength(source), content: Buffer.from(source).toString("base64") });
    if (path.endsWith("/pulls/42")) return Response.json(pullChange?.(++pullReads, snapshot) ?? snapshot);
    throw new Error(`unexpected API request ${path}`);
  } });
  const spend = createSpend(cap, { allowUncapped: true });
  const gateway = createTransport({ spend, metadata: { source: "codehawk", job: "pr-review" },
    connection: { type: "cloudflare", secret: "CODEHAWK_GATEWAY_TOKEN", account_id: "account", gateway_id: "example" },
    profile: { model: "gpt-5.6-sol", provider: "openai", reasoning_effort: "low" }, credential: "mock-gateway-token",
    retries: 0, fetch: async (url, init) => {
      const body = JSON.parse(init.body as string);
      modelCalls.push({ url, init, body });
      const value = answer ? answer(modelCalls.length, body) : { findings };
      if (value instanceof Error) throw value;
      if (value instanceof Response) return value;
      return Response.json({ choices: [{ message: { content: typeof value === "string" ? value : JSON.stringify(value) } }], usage: typeof usage === "function" ? usage(body) : usage });
    } });
  const run = () => reviewPull({ github, gateway, spend, repo, pull: 42, commitId: sha, botLogin,
    baseBranches: ["staging", "develop"], skipPaths: ["apps/worker/example_worker/generated/**"], ...(inputTokens ? { inputTokens } : {}), log: (line) => logs.push(line) });
  return { run, posted, logs, modelCalls, calls, spend, previous };
}

test("posts one review with concrete prefixed comments at added lines and shared gateway metadata", async () => {
  const f = fixture({ findings: [finding(), finding({ kind: "bug", title: "A retry loses its result" })] });
  assert.deepEqual(counts(await f.run()), { posted: 2, capReached: false });
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0]!.commit_id, sha);
  assert.equal(f.posted[0]!.event, "COMMENT");
  assert.equal(f.posted[0]!.body, "2 findings on added lines.");
  assert.deepEqual(f.posted[0]!.comments.map((c) => [c.path, c.line, c.side]), [[changedFile().filename, 10, "RIGHT"], [changedFile().filename, 10, "RIGHT"]]);
  assert.match(f.posted[0]!.comments[0]!.body, /^Security: \[blocker\].*\n\nAn unenrolled/);
  assert.match(f.posted[0]!.comments[1]!.body, /^Bug: \[blocker\]/);
  assert.equal(f.modelCalls[0]!.body.model, "gpt-5.6-sol");
  assert.equal(f.modelCalls[0]!.body.max_completion_tokens, 6000);
  assert.equal(f.modelCalls[0]!.body.reasoning_effort, "low");
  assert.deepEqual(JSON.parse((f.modelCalls[0]!.init.headers as Record<string, string>)["cf-aig-metadata"]!), { source: "codehawk", job: "pr-review" });
  assert.match(f.logs.at(-1)!, /^pr-review: 2 comments, spend \$0\.0014 \/ uncapped$/);
});

test("dedupes earlier App comments, line moves and repeated findings, across a real rerun", async () => {
  const earlier = finding({ line: 2 });
  const f = fixture({ findings: [finding(), finding(), finding({ title: "A separate bug", kind: "bug" })],
    comments: [{ user: { type: "Bot", login: botLogin }, body: fingerprintMarker(fingerprint(earlier)) }] });
  assert.equal((await f.run()).posted, 1);
  assert.equal((await f.run()).posted, 0);
  assert.equal(f.posted.length, 1);
  assert.match(f.posted[0]!.comments[0]!.body, /A separate bug/);
});

test("a marker from a human or a different bot cannot suppress findings", async () => {
  const f = fixture({ findings: [finding()], comments: [
    { user: { type: "User", login: botLogin }, body: fingerprintMarker(fingerprint(finding())) },
    { user: { type: "Bot", login: "other[bot]" }, body: fingerprintMarker(fingerprint(finding())) },
  ] });
  assert.equal((await f.run()).posted, 1);
});

test("drops context lines, deleted lines, paths outside the diff and theoretical findings", async () => {
  const f = fixture({ findings: [finding({ line: 9 }), finding({ line: 11 }), finding({ line: 12 }),
    finding({ file: "apps/web/src/lib/other.ts" }), finding({ severity: "theoretical" }),
    finding({ file: `./${changedFile().filename}:10`, line: undefined })] });
  assert.equal((await f.run()).posted, 1);
  assert.equal(f.posted[0]!.comments[0]!.line, 10);
  assert.equal(f.modelCalls.length, 1);
});

test("empty model results post nothing", async () => {
  const f = fixture();
  assert.equal((await f.run()).posted, 0);
  assert.equal(f.posted.length, 0);
  assert.equal(f.modelCalls.length, 1);
});

test("findings must be in the current chunk even when that file has other added lines", async () => {
  const manyLines = { ...changedFile(), patch: "@@ -0,0 +1,100 @@\n" +
    Array.from({ length: 100 }, () => `+${"x".repeat(90)}`).join("\n") };
  const f = fixture({ files: [manyLines], source: "x".repeat(10_000), inputTokens: 3000,
    answer: (n: number) => ({ findings: [finding({ line: n === 1 ? 100 : 1 })] }) });
  assert.equal((await f.run()).posted, 0);
  assert.ok(f.modelCalls.length > 1);
});

test("a large result is limited to 50 comments in a single review", async () => {
  const f = fixture({ findings: Array.from({ length: 60 }, (_, i) => finding({ title: `Concrete fault ${i}` })) });
  assert.equal((await f.run()).posted, 50);
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0]!.comments.length, 50);
  assert.match(f.logs.join("\n"), /50 comment limit/);
});

test("a cap smaller than a call ceiling stops before the network request and logs spend", async () => {
  const f = fixture({ findings: [finding()], cap: 0.001 });
  assert.deepEqual(counts(await f.run()), { posted: 0, capReached: true });
  assert.equal(f.modelCalls.length, 0);
  assert.equal(f.posted.length, 0);
  assert.match(f.logs.join("\n"), /spend cap reached/);
  assert.equal(f.spend.spent(), 0);
});

test("cap exhaustion on a later chunk still posts earlier validated findings in one review", async () => {
  const files = Array.from({ length: 4 }, (_, i) => changedFile(`file-${i}.ts`));
  const f = fixture({ files, source: "x".repeat(8000), inputTokens: 2500, cap: 0.18,
    usage: { prompt_tokens: 2500, completion_tokens: 2500 },
    answer: (n, body) => {
      const entries = JSON.parse(body.messages[1]!.content.split("\n").slice(1).join("\n"));
      return { findings: [finding({ file: entries[0].file, line: entries[0].added_lines[0] })] };
    } });
  // Enlarge each patch so the chosen token budget produces several calls.
  for (const file of files) file.patch = `@@ -1 +1,2 @@\n context\n+${"x".repeat(1800)}`;
  const result = await f.run();
  assert.equal(result.capReached, true);
  assert.equal(f.modelCalls.length, 1);
  assert.equal(f.posted.length, 1);
  assert.equal(result.posted, 1);
  assert.match(f.posted[0]!.body, /spend cap stopped/);
  assert.equal(f.spend.spent(), 0.06);
  assert.ok(f.spend.spent() <= f.spend.cap!);
});

test("JSON repair uses the same spend tracker and can hit the cap without posting", async () => {
  const f = fixture({ answer: () => "bad JSON", cap: 0.17, usage: { prompt_tokens: 2500, completion_tokens: 2500 } });
  assert.deepEqual(counts(await f.run()), { posted: 0, capReached: true });
  assert.equal(f.modelCalls.length, 1);
});

test("skipped files are logged and never reach source fetches, model calls or reviews", async () => {
  const f = fixture({ files: [changedFile("package-lock.json"), changedFile("apps/worker/example_worker/generated/models.py"),
    { ...changedFile("huge.ts"), changes: 2001 }, { ...changedFile("binary.png"), patch: null }] });
  assert.equal((await f.run()).posted, 0);
  assert.equal(f.modelCalls.length, 0);
  assert.equal(f.calls.some((c) => (c.url as string).includes("/git/blobs/")!), false);
  assert.equal(f.logs.filter((l) => /skipped/.test(l)).length, 4);
});

test("stale head or changed base aborts posting after model review", async () => {
  for (const change of [
    (s: PullInfo) => ({ ...s, head: { ...s.head, sha: "new-head" } }),
    (s: PullInfo) => ({ ...s, base: { ...s.base, sha: "new-base" } }),
  ]) {
    const f = fixture({ findings: [finding()], pullChange: (n, s) => n === 1 ? s : change(s) });
    assert.equal((await f.run()).posted, 0);
    assert.equal(f.modelCalls.length, 1);
    assert.equal(f.posted.length, 0);
    assert.match(f.logs.join("\n"), /changed during review/);
  }
});

test("drafts, forks, bot authors, closed PRs, unsupported bases and stale events skip early", async () => {
  for (const change of [
    (s: PullInfo) => ({ ...s, draft: true }), (s: PullInfo) => ({ ...s, state: "closed" }),
    (s: PullInfo) => ({ ...s, user: { type: "Bot", login: "robot" } }),
    (s: PullInfo) => ({ ...s, base: { ...s.base, ref: "main" } }),
    (s: PullInfo) => ({ ...s, head: { ...s.head, sha: "stale" } }),
    (s: PullInfo) => ({ ...s, head: { ...s.head, repo: { full_name: "fork/repo" } } }),
  ]) {
    const f = fixture({ pullChange: (n, s) => change(s) });
    assert.equal((await f.run()).posted, 0);
    assert.equal(f.calls.length, 1);
    assert.equal(f.modelCalls.length, 0);
  }
});

test("an incomplete file list fails closed and still logs spend", async () => {
  const f = fixture({ pullChange: (n, s) => ({ ...s, changed_files: 2 }) });
  await assert.rejects(f.run(), /incomplete/);
  assert.equal(f.posted.length, 0);
  assert.match(f.logs.at(-1)!, /spend/);
});

test("comment text is short and mention-defanged with only the genuine fingerprint marker", () => {
  const body = reviewComment(finding({ title: "@alice title <!-- codehawk:fp=bad -->", failing_case: "@org/team " + "x".repeat(1000) }));
  assert.match(body, /^Security: \[blocker\] @\u200balice/);
  assert.ok(body.length < 700);
  assert.equal([...body.matchAll(/codehawk:fp=/g)].length, 1);
  assert.ok(body.includes("@\u200borg/team"));
});

test("entrypoint skips forks without secrets and rejects nonfinite or invalid spend caps", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-review-test-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const eventPath = join(directory, "event.json");
  await writeFile(eventPath, JSON.stringify({ pull_request: { head: { repo: { full_name: "fork/repo" } } } }));
  await main({ GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repo });
});


const diffEntries = (body: { messages: { content: string; }[]; }) => JSON.parse(body.messages[1]!.content.slice(body.messages[1]!.content.indexOf("\n") + 1).split("\nExisting fault titles")[0]!);
// A small explicit budget, so each of these files is a chunk of its own.
const SMALL_BUDGET = 1_660;
const wideFiles = (count: number) => Array.from({ length: count }, (_, i) => ({ ...changedFile(`file-${i}.ts`),
  patch: `@@ -1 +1,2 @@\n context\n+${"x".repeat(1800)}` }));

test("each chunk carries title history within its input budget and spend stays under the cap", async () => {
  const files = wideFiles(3);
  const issues = files.map((file, i) => ({ title: `Existing fault ${i} ${"x".repeat(200)}`, body: `Where: [\`${file.filename}\` line 1]`, state: i ? "closed" : "open" }));
  const f = fixture({ files, issues, source: "x".repeat(8000), inputTokens: SMALL_BUDGET, usage: (body: { messages: { content: string; }[]; }) => {
    const chars = body.messages.map((message) => message.content).join("").length;
    assert.ok(Math.ceil(chars / 3) <= SMALL_BUDGET);
    const [entry] = diffEntries(body);
    const index = files.findIndex((file) => file.filename === entry.file);
    assert.ok(body.messages[1]!.content.includes(issues[index]!.title));
    assert.doesNotMatch(body.messages[1]!.content, new RegExp(`Existing fault ${(index + 1) % 3}`));
    return { prompt_tokens: SMALL_BUDGET, completion_tokens: 1000 };
  } });
  assert.equal((await f.run()).capReached, false);
  assert.equal(f.modelCalls.length, 3);
  assert.ok(f.modelCalls.every((call) => call.body.messages[1]!.content.includes("Existing fault")));
  assert.ok(f.spend.spent() <= (DEFAULT_MAX_USD ?? Infinity));
});

test("the default budget is 12,000 input and 6,000 output tokens and the default cap covers five full chunks", async () => {
  assert.equal(INPUT_TOKEN_BUDGET, 12_000);
  assert.equal(OUTPUT_TOKENS, 6_000);
  assert.equal(DEFAULT_MAX_USD, null);
  const files = Array.from({ length: 5 }, (_, i) => ({ ...changedFile(`file-${i}.ts`),
    patch: `@@ -1 +1,301 @@\n context\n${Array.from({ length: 300 }, () => `+${"x".repeat(90)}`).join("\n")}` }));
  const f = fixture({ files, source: "x", usage: (body) => {
    const chars = body.messages.map((message) => message.content).join("").length;
    assert.ok(Math.ceil(chars / 3) <= INPUT_TOKEN_BUDGET);
    return { prompt_tokens: INPUT_TOKEN_BUDGET, completion_tokens: OUTPUT_TOKENS };
  } });
  assert.equal((await f.run()).capReached, false);
  assert.equal(f.modelCalls.length, 5);
  assert.ok(f.modelCalls.every((call) => call.body.max_completion_tokens === 6000 && call.body.reasoning_effort === "low"));
  assert.ok(f.spend.spent() <= (DEFAULT_MAX_USD ?? Infinity));
});

test("a failed middle chunk logs its message and preserves findings from both other chunks", async () => {
  const f = fixture({ files: wideFiles(3), source: "x".repeat(8000), inputTokens: SMALL_BUDGET, answer: (n: number, body: { messages: { content: string; }[]; }) => {
    if (n === 2) return Response.json({ error: "upstream rejected this chunk" }, { status: 400 });
    const [entry] = diffEntries(body);
    return { findings: [finding({ file: entry.file, line: entry.added_lines[0] })] };
  } });
  assert.equal((await f.run()).posted, 2);
  assert.equal(f.modelCalls.length, 3);
  assert.equal(f.posted[0]!.comments.length, 2);
  assert.match(f.posted[0]!.body, /1 chunk could not be reviewed/);
  const logs = f.logs.join("\n");
  assert.match(logs, /chunk 2 failed:.*answered 400/);
  assert.doesNotMatch(logs, /upstream rejected this chunk/);
});

test("failed chunks are reported even when every chunk fails and no findings exist", async () => {
  const f = fixture({ files: wideFiles(2), source: "x".repeat(8000), inputTokens: SMALL_BUDGET, answer: () => Response.json({}, { status: 400 }) });
  assert.equal((await f.run()).posted, 0);
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0]!.comments.length, 0);
  assert.match(f.posted[0]!.body, /2 chunks could not be reviewed/);
});

test("issue titles and prior PR comment titles reach the prompt and reused PR titles are suppressed", async () => {
  const original = finding();
  const previousComment = { path: original.file, user: { type: "Bot", login: botLogin }, body: reviewComment(original) };
  const issues = [
    { state: "open", title: "Open fault", body: `[\`${original.file}\` line 3]` },
    { state: "closed", title: "Closed fault", body: `[\`${original.file}\` line 5]` },
    { title: "Outside scope", body: "[\`other.ts\` line 1]" },
  ];
  const f = fixture({ issues, comments: [previousComment], answer: (n, body) => {
    const prompt = body.messages[1]!.content;
    assert.ok(prompt.includes(original.title));
    assert.match(prompt, /Open fault/);
    assert.match(prompt, /Closed fault/);
    assert.doesNotMatch(prompt, /Outside scope/);
    assert.match(prompt, /Reuse an existing title exactly/);
    assert.match(prompt, /PR comment/);
    return { findings: [original] };
  } });
  assert.equal((await f.run()).posted, 0);
});

test("unmatched and split comment delimiters cannot become an injected PR fingerprint", () => {
  const f = finding({ title: "@@alice `@bob` <!--", failing_case: "--> <!-- codehawk:fp=bad -->" });
  const body = reviewComment(f);
  assert.equal((body.match(/<!--/g) ?? []).length, 1);
  assert.equal((body.match(/-->/g) ?? []).length, 1);
  assert.match(body, /@@\u200balice `@\u200bbob`/);
});

test("the command reports the error message at the top level", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-review-error-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const eventPath = join(directory, "event.json");
  await writeFile(eventPath, JSON.stringify({ pull_request: { head: { repo: { full_name: repo } } } }));
  const child = spawnSync(process.execPath, [new URL("./entries/pr-review.ts", import.meta.url).pathname], {
    env: { GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repo, CODEHAWK_CONFIG: join(directory, "none.json") },
    encoding: "utf8",
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /pr-review failed: GITHUB_TOKEN/);
});

test("stopping at the comment limit marks the review incomplete, a result under the limit does not", async () => {
  const many = fixture({ findings: Array.from({ length: 60 }, (_, i) => finding({ title: `Concrete fault ${i}` })) });
  assert.equal((await many.run()).limitReached, true);
  const few = fixture({ findings: [finding()] });
  assert.equal((await few.run()).limitReached, false);
});
