export interface ModelCall { messages: { role?: string; content: string }[]; model?: string; max_tokens?: number }
// Shared by the tests of reviewing only what changed since the last review.
import { createTransport, createSpend } from "../gateway.ts";
import { createGitHub } from "../github.ts";

export const repo = "example/example-repo";
export const botLogin = "codehawk-app[bot]";
export const head = "a".repeat(40);
export const last = "c".repeat(40);
export const fileA = "apps/web/src/a.ts";
export const fileB = "apps/web/src/b.ts";
// The PR adds lines 1 to 4 of a.ts and line 1 of b.ts.
const prFiles = [
  { filename: fileA, sha: head, changes: 4, status: "added", patch: "@@ -0,0 +1,4 @@\n+one\n+two\n+three\n+four" },
  { filename: fileB, sha: head, changes: 1, status: "added", patch: "@@ -0,0 +1 @@\n+only" },
];
// Since the last review only lines 3 and 4 of a.ts were added.
export const sinceFiles = [{ filename: fileA, status: "modified", patch: "@@ -1,2 +1,4 @@\n one\n two\n+three\n+four" }];
export const entriesOf = (call: ModelCall) => {
  const content = call.messages.at(-1)!.content;
  return JSON.parse(content.slice(content.indexOf("\n") + 1).split("\nExisting fault titles")[0]!.split("\nArea rules")[0]!);
};

export function fixture({ compare = { status: "ahead", files: sinceFiles }, compareStatus = 200, summary = null, reviewComments = [] }: { compare?: import("../pr-review-api.ts").Comparison; compareStatus?: number; summary?: string | null; reviewComments?: object[] } = {}) {
  const requests: { method: string|undefined; path: string; }[] = [], modelCalls: ModelCall[] = [], logs: string[] = [], summaryBodies: string[] = [];
  const github = createGitHub({ repo, token: "mock", fetch: async (url, init) => {
    const path = new URL(url).pathname;
    requests.push({ method: init.method, path });
    if (init.method !== "GET") {
      if (path.includes("/issues/")) summaryBodies.push(JSON.parse(init.body as string).body);
      return Response.json({ id: 1, html_url: "x" }, { status: 201 });
    }
    if (path === `/repos/${repo}/compare/${last}...${head}`) return compareStatus === 200 ? Response.json(compare) : new Response("{}", { status: compareStatus });
    if (path === `/repos/${repo}/pulls/42`) return Response.json({ state: "open", draft: false, title: "t", body: "", user: { type: "User", login: "dev" },
      changed_files: 2, head: { sha: head, repo: { full_name: repo } }, base: { ref: "staging", sha: "b".repeat(40) } });
    if (path === `/repos/${repo}/pulls/42/files`) return Response.json(prFiles);
    if (path === `/repos/${repo}/issues/42/comments`) return Response.json(summary ? [{ id: 7, user: { type: "Bot", login: botLogin }, body: summary }] : []);
    if (path === `/repos/${repo}/pulls/42/comments`) return Response.json(reviewComments);
    if (path.endsWith("/comments") || path.endsWith("/issues")) return Response.json([]);
    if (path.includes("/contents/")) return new Response("{}", { status: 404 });
    if (path.includes("/git/blobs/")) return Response.json({ encoding: "base64", size: 20, content: Buffer.from("one\ntwo\nthree\nfour").toString("base64") });
    throw new Error(`unexpected API request ${path}`);
  } });
  const spend = createSpend(1);
  const gateway = createTransport({ spend, metadata: { source: "codehawk", job: "pr-review" }, retries: 0,
    connection: { type: "cloudflare", secret: "CODEHAWK_GATEWAY_TOKEN", account_id: "a", gateway_id: "g" },
    profile: { model: "gpt-5.6-sol", provider: "openai", reasoning_effort: "low" }, credential: "t",
    fetch: async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      modelCalls.push(body);
      const isSummary = /confidence/.test(body.messages[0].content);
      const value = isSummary ? { confidence: 5, confidence_reason: "ok", impact: "low", impact_reason: "ok", summary: "ok", changes: [], files: [], diagram: "" }
        : { findings: [{ title: "Old line fault", severity: "small", kind: "bug", file: fileA, line: 1, failing_case: "x", evidence: "one" },
          { title: "New line fault", severity: "small", kind: "bug", file: fileA, line: 3, failing_case: "x", evidence: "three" }] };
      return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } });
    } });
  const base = { github, gateway, spend, repo, pull: 42, commitId: head, botLogin, baseBranches: ["staging"], log: (l: string) => logs.push(l) };
  return { base, requests, modelCalls, logs, summaryBodies };
}
