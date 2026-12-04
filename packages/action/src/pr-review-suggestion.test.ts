
import type { ReviewComment, } from "./github.ts";
interface ModelBody { model: string; messages: { role: string; content: string }[]; max_completion_tokens?: number; [key: string]: unknown }
interface ModelCall { url: string; init: RequestInit; body: ModelBody }
interface PostedReview { commit_id: string; event: string; body: string; comments: (ReviewComment & { side: string })[] }
import { test } from "vitest";
import assert from "node:assert/strict";
import { createTransport, createSpend } from "./gateway.ts";
import { createGitHub } from "./github.ts";
import { toFinding, fingerprint } from "./findings.ts";
import { reviewPull, reviewComment, suggestionFor } from "./pr-review.ts";
import { systemPrompt } from "./pr-review-prompt.ts";

const repo = "example/example-repo";
const botLogin = "codehawk-app[bot]";
const sha = "a".repeat(40);
const file = "apps/web/src/lib/format.ts";
// Lines 10, 11 and 12 are added, 9 and 13 are context.
const changed = { filename: file, sha, changes: 3, status: "modified",
  patch: "@@ -9,2 +9,5 @@\n context\n+const a = 1;\n+const b = 2;\n+return a + b;\n tail" };
const source = "context\nconst a = 1;\nconst b = 2;\nreturn a + b;\ntail";
const finding = (extra = {}) => ({ title: "Sum drops the sign", severity: "small", kind: "bug", file, line: 11,
  failing_case: "A negative b loses its sign.", evidence: "const b = 2;", ...extra });
const added = new Set([10, 11, 12]);

test("the finding shape keeps an optional suggestion with its line range and code", () => {
  const raw = finding({ suggestion: { start_line: 11, end_line: 12, code: "const b = -2;\nreturn a - b;" } });
  assert.deepEqual(toFinding(raw).finding!.suggestion, { start_line: 11, end_line: 12, code: "const b = -2;\nreturn a - b;" });
  assert.equal(toFinding(finding()).finding!.suggestion, undefined);
  assert.equal(toFinding(finding({ suggestion: "just text" })).finding!.suggestion, undefined);
  assert.equal(toFinding(finding({ suggestion: "just text" })).problems, undefined);
  assert.equal(fingerprint(raw), fingerprint(finding()));
  assert.match(systemPrompt(), /"suggestion"/);
});

test("a suggestion is kept only for a short run of added lines that holds the finding's line", () => {
  const s = (start_line: number, end_line: number, code = "const b = -2;") => ({ ...finding(), suggestion: { start_line, end_line, code } });
  assert.deepEqual(suggestionFor(s(11, 11), added), { startLine: 11, endLine: 11, code: "const b = -2;" });
  assert.deepEqual(suggestionFor(s(10, 12, "x\ny"), added), { startLine: 10, endLine: 12, code: "x\ny" });
  assert.deepEqual(suggestionFor(s(11, 11, ""), added), { startLine: 11, endLine: 11, code: "" });
  for (const [label, bad] of [
    ["context line", s(9, 11)], ["past the added lines", s(11, 13)], ["finding line outside", s(12, 12)],
    ["reversed", s(12, 11)], ["not whole", s(11.5, 12)],
    ["fence", s(11, 11, "```\nx")], ["comment", s(11, 11, "x <!-- y")], ["comment end", s(11, 11, "a --> b")],
    ["mention", s(11, 11, "import x from \"@/lib/x\";\n@Injectable()")], ["too long", s(11, 11, "x".repeat(2001))],
    ["too many lines", s(11, 11, Array.from({ length: 11 }, () => "x").join("\n"))], ["carriage return", s(11, 11, "a\r\nb")],
    ["no suggestion", finding()],
  ] as const) assert.equal(suggestionFor(bad!, added), null, label!);
  assert.equal(suggestionFor(s(1, 11), new Set(Array.from({ length: 11 }, (_, i) => i + 1))), null, "more than ten lines replaced");
});

test("the line comment shows the suggestion as a GitHub suggestion block before the marker", () => {
  const body = reviewComment(finding(), { suggestion: { startLine: 11, endLine: 12, code: "const b = -2;\nreturn a - b;" } });
  assert.match(body, /A negative b loses its sign\.\n\n```suggestion\nconst b = -2;\nreturn a - b;\n```\n/);
  assert.ok(body.indexOf("```suggestion") < body.indexOf("<!--"));
  assert.doesNotMatch(reviewComment(finding()), /```suggestion/);
});

function fixture(answer: { findings: { title: string; severity: string; kind: string; file: string; line: number; failing_case: string; evidence: string; }[]; }) {
  const reviews: { comments: (import("./github.ts").ReviewComment & {side:string;start_line?:number;start_side?:string})[] }[] = [];
  const github = createGitHub({ repo, token: "mock", fetch: async (url, init) => {
    const path = new URL(url).pathname;
    if (init.method === "POST") { reviews.push(JSON.parse(init.body as string)); return Response.json({ id: 1, html_url: "r" }, { status: 201 }); }
    if (path.endsWith("/issues")) return Response.json([]);
    if (path.endsWith("/files")) return Response.json([changed]);
    if (path.endsWith("/comments")) return Response.json([]);
    if (path.includes("/git/blobs/")) return Response.json({ encoding: "base64", size: source.length, content: Buffer.from(source).toString("base64") });
    if (path.endsWith("/pulls/42")) return Response.json({ state: "open", draft: false, user: { type: "User", login: "dev" }, changed_files: 1,
      head: { sha, repo: { full_name: repo } }, base: { ref: "staging", sha: "b".repeat(40) } });
    throw new Error(`unexpected API request ${path}`);
  } });
  const spend = createSpend(1);
  const gateway = createTransport({ spend, metadata: { source: "codehawk", job: "pr-review" }, retries: 0,
    connection: { type: "cloudflare", secret: "CODEHAWK_GATEWAY_TOKEN", account_id: "a", gateway_id: "g" },
    profile: { model: "gpt-5.6-sol", provider: "openai", reasoning_effort: "low" }, credential: "t",
    fetch: async () => Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }) });
  return { reviews, run: () => reviewPull({ github, gateway, spend, repo, pull: 42, commitId: sha, botLogin, baseBranches: ["staging"], log: () => {} }) };
}

test("a multi-line suggestion is posted as a range comment on the new side ending at its last line", async () => {
  const f = fixture({ findings: [finding({ suggestion: { start_line: 11, end_line: 12, code: "const b = -2;\nreturn a - b;" } })] });
  await f.run();
  const [comment] = f.reviews[0]!.comments;
  assert.equal(comment!.start_line, 11);
  assert.equal(comment!.start_side, "RIGHT");
  assert.equal(comment!.line, 12);
  assert.equal(comment!.side, "RIGHT");
  assert.match(comment!.body, /```suggestion\nconst b = -2;\nreturn a - b;\n```/);
});

test("a one-line suggestion stays a single-line comment and a bad suggestion still posts the finding without it", async () => {
  const one = fixture({ findings: [finding({ suggestion: { start_line: 11, end_line: 11, code: "const b = -2;" } })] });
  await one.run();
  assert.equal(one.reviews[0]!.comments[0]!.start_line, undefined);
  assert.equal(one.reviews[0]!.comments[0]!.line, 11);
  assert.match(one.reviews[0]!.comments[0]!.body, /```suggestion\nconst b = -2;\n```/);
  const bad = fixture({ findings: [finding({ suggestion: { start_line: 9, end_line: 11, code: "x" } })] });
  await bad.run();
  assert.equal(bad.reviews[0]!.comments.length, 1);
  assert.equal(bad.reviews[0]!.comments[0]!.line, 11);
  assert.equal(bad.reviews[0]!.comments[0]!.start_line, undefined);
  assert.doesNotMatch(bad.reviews[0]!.comments[0]!.body, /```suggestion/);
});
