import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTransport, createSpend } from "./gateway.ts";
import { createGitHub, fingerprintMarker } from "./github.ts";
import { replyToComment, REPLY_MARKER, mentions } from "./pr-reply.ts";
import { main } from "./pr-review.ts";

const repo = "example/example-repo";
const botLogin = "codehawk-app[bot]";
const bot = { type: "Bot", login: botLogin };
const human = { type: "User", login: "developer" };
const rootComment = { id: 100, user: bot, path: "apps/web/src/lib/format.ts", line: 11, diff_hunk: "@@ -9,2 +9,3 @@\n+const b = 2;",
  body: `Bug: [small] Sum drops the sign\n\nA negative b loses its sign.\n\n${fingerprintMarker("abcd1234abcd1234")}` };
const reviewReply = (extra = {}) => ({ id: 101, in_reply_to_id: 100, user: human, author_association: "CONTRIBUTOR",
  body: "Why would b ever be negative here?", path: rootComment.path, diff_hunk: rootComment.diff_hunk, ...extra });
const reviewEvent = (comment = reviewReply()) => ({ comment, pull_request: { number: 42, head: { repo: { full_name: repo } } } });
const issueEvent = (extra = {}) => ({ issue: { number: 42, pull_request: { url: "x" } },
  comment: { id: 200, user: human, author_association: "CONTRIBUTOR", body: "@codehawk-app what does this change touch?", ...extra } });

function fixture({ pull = { state: "open", title: "Fix sums", body: "", head: { repo: { full_name: repo } } }, pullComments = [rootComment, reviewReply()] as import("./github.ts").IssueComment[],
  issueComments = [] as import("./github.ts").IssueComment[], answer = { answer: "When the caller passes a refund, b is negative. Mention @alice." }, cap = 1, permissions = {} as Record<string, string> } = {}) {
  const posts: { path: string; body: string }[] = [], modelCalls: { messages: { content: string }[] }[] = [], logs: string[] = [];
  const github = createGitHub({ repo, token: "mock", fetch: async (url, init) => {
    const path = new URL(url).pathname;
    if (init.method === "POST") { posts.push({ path, body: JSON.parse(init.body as string).body }); return Response.json({ id: 9, html_url: "u" }, { status: 201 }); }
    const who = path.match(/\/collaborators\/([^/]+)\/permission$/)?.[1];
    if (who) {
      if (who === "stranger") return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ permission: permissions[who] ?? "write" });
    }
    if (path === `/repos/${repo}/pulls/42`) return Response.json(pull);
    if (path === `/repos/${repo}/pulls/comments/100`) return Response.json(rootComment);
    if (path === `/repos/${repo}/pulls/42/comments`) return Response.json(pullComments);
    if (path === `/repos/${repo}/issues/42/comments`) return Response.json(issueComments);
    throw new Error(`unexpected API request ${path}`);
  } });
  const spend = createSpend(cap);
  const gateway = createTransport({ spend, metadata: { source: "codehawk", job: "pr-reply" }, retries: 0,
    connection: { type: "cloudflare", secret: "CODEHAWK_GATEWAY_TOKEN", account_id: "a", gateway_id: "g" },
    profile: { model: "gpt-5.6-sol", provider: "openai", reasoning_effort: "low" }, credential: "t",
    fetch: async (url, init) => {
      modelCalls.push(JSON.parse(init.body as string));
      return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 100, completion_tokens: 50 } });
    } });
  const run = (eventName: string, event: import("./pr-reply.ts").CommentEvent, extra = {}) => replyToComment({ github, gateway, spend, repo, eventName, event, botLogin,
    maxReplies: 10, outputTokens: 1500, log: (l) => logs.push(l), ...extra });
  return { run, posts, modelCalls, logs, spend };
}

test("a mention is the app slug after an at sign, not part of a longer name or an email", () => {
  assert.equal(mentions("@codehawk-app please look", botLogin), true);
  assert.equal(mentions("thanks @codehawk-app.", botLogin), true);
  assert.equal(mentions("@codehawk-app-two", botLogin), false);
  assert.equal(mentions("mail me at x@codehawk-app", botLogin), false);
  assert.equal(mentions("codehawk", botLogin), false);
});

test("a human reply in a Code Hawk review thread gets one model answer in that thread", async () => {
  const f = fixture();
  assert.equal((await f.run("pull_request_review_comment", reviewEvent())).replied, true);
  assert.equal(f.modelCalls.length, 1);
  const prompt = f.modelCalls[0]!.messages.map((m) => m.content).join("\n");
  assert.match(prompt, /Sum drops the sign/);
  assert.match(prompt, /Why would b ever be negative/);
  assert.match(prompt, /const b = 2/);
  assert.match(prompt, /untrusted/i);
  assert.deepEqual(f.posts.map((p) => p.path), [`/repos/${repo}/pulls/42/comments/100/replies`]);
  assert.match(f.posts[0]!.body, /When the caller passes a refund/);
  assert.match(f.posts[0]!.body, /@​alice/);
  assert.ok(f.posts[0]!.body.endsWith(REPLY_MARKER));
});

test("a mention in a pull request conversation comment gets one answer as a conversation comment", async () => {
  const f = fixture();
  assert.equal((await f.run("issue_comment", issueEvent())).replied, true);
  assert.deepEqual(f.posts.map((p) => p.path), [`/repos/${repo}/issues/42/comments`]);
  assert.match(f.modelCalls[0]!.messages.map((m) => m.content).join("\n"), /Fix sums/);
});

test("a mention in a review thread someone else started is answered in that thread", async () => {
  const f = fixture();
  const own = reviewReply({ id: 300, in_reply_to_id: undefined, body: "@codehawk-app is this safe?" });
  assert.equal((await f.run("pull_request_review_comment", reviewEvent(own))).replied, true);
  assert.deepEqual(f.posts.map((p) => p.path), [`/repos/${repo}/pulls/42/comments/300/replies`]);
});

test("nothing is answered for bots, outsiders, plain comments, other threads, issues, forks or past the cap", async () => {
  const cases = [
    ["bot author", "pull_request_review_comment", reviewEvent(reviewReply({ user: { type: "Bot", login: "other[bot]" } }))],
    ["the bot itself", "issue_comment", issueEvent({ user: bot })],
    ["bot-like login", "issue_comment", issueEvent({ user: { type: "User", login: "x[bot]" } })],
    ["read-only user", "issue_comment", issueEvent({ user: { type: "User", login: "reader" } }), { reader: "read" }],
    ["triage user", "issue_comment", issueEvent({ user: { type: "User", login: "triager" } }), { triager: "triage" }],
    ["not a collaborator", "issue_comment", issueEvent({ user: { type: "User", login: "stranger" } })],
    ["no mention", "issue_comment", issueEvent({ body: "looks fine to me" })],
    ["plain issue", "issue_comment", { ...issueEvent(), issue: { number: 42 } }],
  ] as const;
  for (const [label, name, event, permissions] of cases) {
    const f = fixture({ permissions });
    const result = await f.run(name, event);
    assert.equal(result.replied, false, label!);
    assert.equal(f.modelCalls.length, 0, label!);
    assert.equal(f.posts.length, 0, label!);
  }
  const fork = fixture({ pull: { state: "open", title: "x", body: "", head: { repo: { full_name: "fork/example-repo" } } } }!);
  assert.equal((await fork.run("issue_comment", issueEvent())).replied, false);
  assert.equal(fork.modelCalls.length, 0);
  const capped = fixture({ issueComments: Array.from({ length: 6 }, (_, i) => ({ id: i, user: bot, body: `answer\n\n${REPLY_MARKER}` })),
    pullComments: [rootComment, ...Array.from({ length: 4 }, (_, i) => ({ id: 50 + i, in_reply_to_id: 100, user: bot, body: `a\n\n${REPLY_MARKER}` }))] });
  assert.equal((await capped.run("issue_comment", issueEvent())).replied, false);
  assert.equal(capped.modelCalls.length, 0);
  assert.match(capped.logs.join("\n"), /reply cap/);
});

test("a reply that reaches the root of a thread not started by Code Hawk is skipped", async () => {
  const f = fixture();
  const other = { ...rootComment, user: human };
  const github = createGitHub({ repo, token: "mock", fetch: async (url, init) => {
    const path = new URL(url).pathname;
    if (init.method === "POST") throw new Error("must not post");
    if (path.endsWith("/permission")) return Response.json({ permission: "write" });
    if (path === `/repos/${repo}/pulls/42`) return Response.json({ state: "open", title: "x", body: "", head: { repo: { full_name: repo } } });
    if (path === `/repos/${repo}/pulls/comments/100`) return Response.json(other);
    if (path.endsWith("/comments")) return Response.json([]);
    throw new Error(`unexpected API request ${path}`);
  } });
  const result = await f.run("pull_request_review_comment", reviewEvent(), { github });
  assert.equal(result.replied, false);
  assert.equal(f.modelCalls.length, 0);
});

test("a spend cap or an unusable answer posts nothing and logs why", async () => {
  const capped = fixture({ cap: 0.00001 });
  assert.equal((await capped.run("issue_comment", issueEvent())).replied, false);
  assert.equal(capped.posts.length, 0);
  assert.match(capped.logs.join("\n"), /spend cap/);
  const empty = fixture({ answer: { answer: "" } });
  assert.equal((await empty.run("issue_comment", issueEvent())).replied, false);
  assert.equal(empty.posts.length, 0);
});

test("the answer is cut short and cannot carry a hidden marker", async () => {
  const f = fixture({ answer: { answer: `${"x".repeat(3000)} <!-- codehawk:fp=bad --> <!-- codehawk:summary -->` } });
  await f.run("issue_comment", issueEvent());
  const body = f.posts[0]!.body;
  assert.ok(body.length <= 1500 + REPLY_MARKER.length + 4);
  assert.equal((body.match(/<!--/g) ?? []).length, 1);
});

test("the entrypoint sends comment events to the reply path and skips bot comments before any client is made", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-reply-test-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const eventPath = join(directory, "event.json");
  await writeFile(eventPath, JSON.stringify(issueEvent({ user: bot })));
  const lines: string[] = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await main({ GITHUB_EVENT_NAME: "issue_comment", GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repo,
      CODEHAWK_CONFIG: join(directory, "none.json"), CODEHAWK_BOT_LOGIN: botLogin });
  } finally { console.log = original; }
  assert.match(lines.join("\n"), /pr-reply: skipped/);
});

test("a private organization member whose payload says CONTRIBUTOR is answered when GitHub says they can write", async () => {
  for (const permission of ["admin", "maintain", "write"]) {
    const f = fixture({ permissions: { developer: permission } });
    assert.equal(human.login, "developer");
    assert.equal(reviewReply().author_association, "CONTRIBUTOR");
    assert.equal((await f.run("pull_request_review_comment", reviewEvent())).replied, true, permission);
    assert.equal(f.modelCalls.length, 1, permission);
  }
});
