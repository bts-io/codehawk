import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./pr-review.ts";
import { summaryState } from "./pr-summary.ts";
import { costUsd } from "./prices.ts";

test("uncapped reviews finish beyond $1, account for the summary and checkpoint the head through the entrypoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-review-uncapped-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const repo = "example/example-repo", sha = "a".repeat(40), botLogin = "codehawk-app[bot]";
  const source = "context\n" + `${"x".repeat(90)}\n`.repeat(300);
  const files = Array.from({ length: 8 }, (_, i) => ({ filename: `file-${i}.ts`, sha,
    status: "modified", changes: 300,
    patch: `@@ -1 +1,301 @@\n context\n${Array.from({ length: 300 }, () => `+${"x".repeat(90)}`).join("\n")}` }));
  const snapshot = { state: "open", draft: false, user: { type: "User", login: "developer" }, changed_files: files.length,
    head: { sha, repo: { full_name: repo } }, base: { ref: "staging", sha: "b".repeat(40) } };
  const eventPath = join(directory, "event.json"), configPath = join(directory, "config.json");
  await writeFile(eventPath, JSON.stringify({ pull_request: { ...snapshot, number: 42 } }));
  const env = { GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repo, CODEHAWK_CONFIG: ".github/codehawk.json",
    GITHUB_TOKEN: "mock", CODEHAWK_BOT_LOGIN: botLogin,
    CODEHAWK_GATEWAY_TOKEN: "mock" };
  let comments: import("./github.ts").IssueComment[], prompts: { max_completion_tokens: number }[], logs: string[];
  vi.spyOn(console, "log").mockImplementation((line) => logs.push(line));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
    const path = new URL(url as string).pathname;
    if (path.endsWith("/openai/chat/completions")) {
      const body = JSON.parse(init.body as string);
      prompts.push(body);
      const summary = body.messages[0].content.startsWith("You write the summary");
      const value = summary ? { confidence: 5, confidence_reason: "No concrete fault found.", impact: "low",
        impact_reason: "Changes only the listed files.", summary: "Updates the listed files.", changes: [], files: [], diagram: "" }
        : { findings: [] };
      return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }],
        usage: { prompt_tokens: 12000, completion_tokens: summary ? 2000 : 6000 } });
    }
    if (init.method === "POST" && path.endsWith("/issues/42/comments")) {
      comments.push({ id: 900, body: JSON.parse(init.body as string).body, user: { type: "Bot", login: botLogin } });
      return Response.json({ id: 900 }, { status: 201 });
    }
    assert.equal(init.method, "GET", `unexpected write ${path}`);
    if (path === `/repos/${repo}`) return Response.json({ default_branch: "main" });
    if (path.includes("/contents/")) return Response.json({ encoding: "base64", content: Buffer.from(await import("node:fs/promises").then((fs) => fs.readFile(configPath, "utf8"))).toString("base64") });
    if (path.endsWith("/pulls/42")) return Response.json(snapshot);
    if (path.endsWith("/pulls/42/files")) return Response.json(files);
    if (path.includes("/git/blobs/")) return Response.json({ encoding: "base64", size: source.length, content: Buffer.from(source).toString("base64") });
    if (path.endsWith("/issues/42/comments")) return Response.json(comments);
    if (path.endsWith("/comments") || path.endsWith("/issues")) return Response.json([]);
    throw new Error(`unexpected request ${path}`);
  });
  for (const caps of [{}, { pr_review: null }]) {
    comments = [] as import("./github.ts").IssueComment[]; prompts = []; logs = [];
    await writeFile(configPath, JSON.stringify({ provider: "cloudflare", upstream: "openai", model: "gpt-5.6-sol",
      base_url: "https://gateway.ai.cloudflare.com/v1/mock/mock", reasoning_effort: "low", pr_review: { rule_chars: 0 }, caps }));
    const result = await main(env) as import("./pr-review.ts").ReviewOutcome;
    assert.equal(result!.capReached, false);
    assert.equal(result!.limitReached, false);
    assert.equal(result!.failedChunks, 0);
    assert.equal(result!.files.filter((f) => !f.reason).length, files.length);
    assert.equal(prompts.length, 9);
    assert.equal(prompts.filter((p) => p.max_completion_tokens === 6000).length, 8);
    const expected = 8 * costUsd("gpt-5.6-sol", 12000, 6000) + costUsd("gpt-5.6-sol", 12000, 2000);
    assert.ok(expected > 1);
    assert.deepEqual(summaryState(comments![0]!.body!), { sha, reviews: 1 });
    assert.ok(comments![0]!.body!.includes(`Model spend $${expected.toFixed(4)} (uncapped)`));
    assert.doesNotMatch(comments![0]!.body!, /\$null|\$Infinity|\$NaN|of the .* cap/);
    assert.ok(logs.some((line) => /spend \$[\d.]+ \/ uncapped$/.test(line)));
    const rerun = await main(env) as import("./pr-review.ts").ReviewOutcome;
    assert.equal(rerun!.unchanged, true);
    assert.equal(prompts.length, 9, "the completed checkpoint prevents another full review");
  }
});
