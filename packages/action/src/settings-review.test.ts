// Contract tests for issue #15 through the PR review entrypoint, with every network call faked.
import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./pr-review.ts";

const repo = "example/example-repo", sha = "a".repeat(40), baseSha = "b".repeat(40), botLogin = "codehawk-app[bot]";
const KEY = "sk-test-only-0123456789";
const SETUP_MARKER = "<!-- codehawk:setup -->";

interface Run { comments: { id: number; body: string; user: { type: string; login: string } }[]; prompts: { model: string; max_completion_tokens: number }[]; probes: string[]; headReads: string[]; result: unknown }

async function run({ settings, env = {}, probe = 200, editsSettings = false }: { settings: unknown; env?: Record<string, string>; probe?: number; editsSettings?: boolean }): Promise<Run> {
  const directory = await mkdtemp(join(tmpdir(), "settings-review-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = "context\nconst a = 1;\n";
  const files = [{ filename: "src/a.ts", sha, status: "modified", changes: 1, patch: "@@ -1 +1,2 @@\n context\n+const a = 1;" }];
  if (editsSettings) files.push({ filename: ".github/codehawk.json", sha, status: "modified", changes: 1,
    patch: "@@ -1 +1 @@\n-{ \"provider\": \"openai\", \"model\": \"gpt-5.6-sol\" }\n+{ \"provider\": \"openai\", \"model\": \"gpt-5.6-expensive\" }" });
  const snapshot = { state: "open", draft: false, user: { type: "User", login: "developer" }, changed_files: files.length,
    head: { sha, ref: "feature", repo: { full_name: repo } }, base: { ref: "main", sha: baseSha } };
  const eventPath = join(directory, "event.json");
  await writeFile(eventPath, JSON.stringify({ pull_request: { ...snapshot, number: 42 }, repository: { default_branch: "main" } }));
  const out: Run = { comments: [], prompts: [], probes: [], headReads: [], result: undefined };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init = {}) => {
    const url = new URL(input as string);
    const path = url.pathname;
    if (url.origin === "https://api.openai.com" && path.startsWith("/v1/models/")) {
      out.probes.push(path);
      return new Response(probe === 200 ? JSON.stringify({ id: decodeURIComponent(path.slice(11)) }) : JSON.stringify({ error: { message: "nope" } }), { status: probe });
    }
    if (url.origin === "https://models.example.com" && path === "/v1/models") {
      out.probes.push(`${url.origin}${path}`);
      return Response.json({ data: [{ id: "vendor/model" }] });
    }
    if ((url.origin === "https://api.openai.com" && path === "/v1/chat/completions") || (url.origin === "https://models.example.com" && path === "/v1/chat/completions")) {
      assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
      const body = JSON.parse(init.body as string);
      out.prompts.push(body);
      const summary = body.messages[0].content.startsWith("You write the summary");
      const value = summary ? { confidence: 5, confidence_reason: "No concrete fault found.", impact: "low",
        impact_reason: "Changes only the listed files.", summary: "Updates the listed files.", changes: [], files: [], diagram: "" }
        : { findings: [] };
      return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
    }
    assert.equal(url.origin, "https://api.github.com", `unexpected origin ${url.origin}`);
    if (init.method === "POST" && path.endsWith("/issues/42/comments")) {
      const id = 900 + out.comments.length;
      out.comments.push({ id, body: JSON.parse(init.body as string).body, user: { type: "Bot", login: botLogin } });
      return Response.json({ id }, { status: 201 });
    }
    assert.equal(init.method ?? "GET", "GET", `unexpected write ${path}`);
    if (path === `/repos/${repo}`) return Response.json({ default_branch: "main", full_name: repo });
    if (path === `/repos/${repo}/contents/`) return Response.json([]);
    if (path.startsWith(`/repos/${repo}/contents/`)) {
      const ref = url.searchParams.get("ref");
      const file = decodeURIComponent(path.slice(`/repos/${repo}/contents/`.length));
      if (file === ".github/codehawk.json" && ref !== "main") out.headReads.push(`${file}@${ref}`);
      if (file === ".github/codehawk.json" && ref === "main" && settings !== undefined) {
        return Response.json({ encoding: "base64", content: Buffer.from(JSON.stringify(settings)).toString("base64") });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (path.endsWith("/pulls/42")) return Response.json(snapshot);
    if (path.endsWith("/pulls/42/files")) return Response.json(files);
    if (path.includes("/git/blobs/")) return Response.json({ encoding: "base64", size: source.length, content: Buffer.from(source).toString("base64") });
    if (path.endsWith("/issues/42/comments")) return Response.json(out.comments);
    if (path.endsWith("/comments") || path.endsWith("/issues")) return Response.json([]);
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
  out.result = await main({ GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: "pull_request",
    CODEHAWK_CONFIG: ".github/codehawk.json", GITHUB_TOKEN: "mock", CODEHAWK_BOT_LOGIN: botLogin, ...env });
  return out;
}

test("only a key secret and a two-line settings file give a full review", async () => {
  const out = await run({ settings: { provider: "openai", model: "gpt-5.6-sol" }, env: { CODEHAWK_OPENAI_API_KEY: KEY } });
  assert.deepEqual(out.probes, ["/v1/models/gpt-5.6-sol"]);
  assert.ok(out.prompts.length >= 2, "review and summary both ran");
  assert.ok(out.prompts.every((p) => p.model === "gpt-5.6-sol"));
  const summary = out.comments.find((c) => !c.body.startsWith(SETUP_MARKER));
  assert.ok(summary, "the summary comment was posted");
  assert.match(summary.body, /Model spend \$\d+\.\d{4} \(uncapped\)/);
  assert.ok(!out.comments.some((c) => c.body.startsWith(SETUP_MARKER)));
  for (const c of out.comments) assert.ok(!c.body.includes(KEY));
  assert.equal((out.result as { failedChunks: number }).failedChunks, 0);
});

test("a pull request that edits the settings is reviewed with the default-branch settings and says so", async () => {
  const out = await run({ settings: { provider: "openai", model: "gpt-5.6-sol" }, env: { CODEHAWK_OPENAI_API_KEY: KEY }, editsSettings: true });
  assert.deepEqual(out.headReads, [], "the head copy of the settings is never read");
  assert.ok(out.prompts.every((p) => p.model === "gpt-5.6-sol"));
  const summary = out.comments.find((c) => !c.body.startsWith(SETUP_MARKER))!;
  assert.ok(summary.body.includes("This pull request changes `.github/codehawk.json`. Code Hawk reviewed it with the settings on `main`. The new settings apply after the change is merged."));
});

test("a missing key posts one setup comment, makes no model call and reports the problem", async () => {
  const out = await run({ settings: { provider: "openai", model: "gpt-5.6-sol" } });
  assert.equal(out.prompts.length, 0);
  assert.equal(out.probes.length, 0);
  assert.equal(out.comments.length, 1);
  assert.ok(out.comments[0]!.body.startsWith(`${SETUP_MARKER}\n**Code Hawk has no key for OpenAI.**`));
  assert.deepEqual(out.result, { setupProblem: "missing_key" });
});

test("a bad model name posts one setup comment naming the model", async () => {
  const out = await run({ settings: { provider: "openai", model: "gpt-5.6-sool" }, env: { CODEHAWK_OPENAI_API_KEY: KEY }, probe: 404 });
  assert.equal(out.prompts.length, 0);
  assert.equal(out.comments.length, 1);
  assert.ok(out.comments[0]!.body.includes("**The OpenAI API does not offer the model `gpt-5.6-sool` to this key.**"));
  assert.ok(!out.comments[0]!.body.includes(KEY));
  assert.deepEqual(out.result, { setupProblem: "unknown_model" });
});

test("no settings at all posts the setup comment instead of skipping silently", async () => {
  const out = await run({ settings: undefined, env: { CODEHAWK_OPENAI_API_KEY: KEY } });
  assert.equal(out.prompts.length, 0);
  assert.equal(out.comments.length, 1);
  assert.ok(out.comments[0]!.body.startsWith(`${SETUP_MARKER}\n**Code Hawk needs a provider and a model.**`));
});

test("caps on: the default-branch cap limits the review and the footer shows it", async () => {
  const out = await run({ settings: { provider: "openai", model: "gpt-5.6-sol", caps: { pr_review: 0.0001 } }, env: { CODEHAWK_OPENAI_API_KEY: KEY } });
  assert.equal((out.result as { capReached: boolean }).capReached, true);
  const summary = out.comments.find((c) => !c.body.startsWith(SETUP_MARKER))!;
  assert.match(summary.body, /Model spend \$\d+\.\d{4} of the \$0\.0001 cap/);
});

test("a gateway endpoint from the settings file carries the review with the gateway token", async () => {
  const out = await run({ settings: { provider: "openai-compatible", base_url: "https://models.example.com/v1", model: "vendor/model" }, env: { CODEHAWK_GATEWAY_TOKEN: KEY } });
  assert.deepEqual(out.probes, ["https://models.example.com/v1/models"]);
  assert.ok(out.prompts.length >= 2);
  assert.ok(out.prompts.every((p) => p.model === "vendor/model"));
  assert.ok(out.comments.some((c) => !c.body.startsWith(SETUP_MARKER) && /Model spend \$\d+\.\d{4} \(uncapped\)/.test(c.body)));
});

test("the entry sets a nonzero exit code for every setup problem", async () => {
  const previous = process.exitCode;
  try {
    for (const kind of ["no_settings", "invalid_settings", "missing_key", "key_rejected", "unknown_model", "setup_check_failed"]) {
      vi.resetModules();
      vi.doMock("./pr-review.ts", () => ({ main: async () => ({ setupProblem: kind }) }));
      process.exitCode = 0;
      await import("./entries/pr-review.ts");
      await Promise.resolve();
      assert.equal(process.exitCode, 1, kind);
    }
  } finally { process.exitCode = previous; vi.doUnmock("./pr-review.ts"); vi.resetModules(); }
});
