// Contract tests for issue #16: a pull request that adds the first settings file gets a neutral result, not a failure.
import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./pr-review.ts";
import { main as flowsMain } from "./flows.ts";

const repo = "example/example-repo", sha = "a".repeat(40), baseSha = "b".repeat(40), botLogin = "codehawk-app[bot]";
const SETUP_MARKER = "<!-- codehawk:setup -->";
const NOTICE = "::notice title=Code Hawk setup::This pull request adds .github/codehawk.json. Code Hawk reviews pull requests after it is merged.";

type File = { filename: string; status: string };
interface Options { files?: File[]; defaultFiles?: Record<string, string>; baseRef?: string; event?: "pull_request" | "issue_comment"; filePages?: number; flows?: boolean }
interface Run { comments: string[]; deleted: number[]; prompts: number; logs: string[]; result: unknown; summary: string; writes: string[]; reads: string[] }

async function run({ files = [{ filename: ".github/codehawk.json", status: "added" }, { filename: ".github/workflows/codehawk.yml", status: "added" }],
  defaultFiles = {}, baseRef = "main", event = "pull_request", filePages = 1, flows = false }: Options = {}): Promise<Run> {
  const directory = await mkdtemp(join(tmpdir(), "settings-pending-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const snapshot = { state: "open", draft: false, user: { type: "Bot", login: botLogin }, changed_files: files.length,
    head: { sha, ref: "codehawk/setup", repo: { full_name: repo } }, base: { ref: baseRef, sha: baseSha } };
  const eventPath = join(directory, "event.json");
  const summaryPath = join(directory, "summary.md");
  await writeFile(summaryPath, "");
  await writeFile(eventPath, JSON.stringify(event === "pull_request"
    ? { pull_request: { ...snapshot, number: 42 }, repository: { default_branch: "main" } }
    : { action: "created", issue: { number: 42, pull_request: { url: "x" } }, comment: { id: 5, body: "@codehawk-app what does this change?", user: { login: "developer", type: "User" } }, repository: { default_branch: "main" } }));
  const out: Run = { comments: [], deleted: [], prompts: 0, logs: [], result: undefined, summary: "", writes: [], reads: [] };
  vi.spyOn(console, "log").mockImplementation((...args) => { out.logs.push(args.join(" ")); });
  vi.spyOn(console, "warn").mockImplementation((...args) => { out.logs.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args) => { out.logs.push(args.join(" ")); });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init = {}) => {
    const url = new URL(input as string);
    const path = url.pathname;
    if (url.origin !== "https://api.github.com") { out.prompts++; return Response.json({ error: "no model in this test" }, { status: 500 }); }
    const method = init.method ?? "GET";
    if (method === "GET") out.reads.push(url.pathname + url.search);
    if (method === "POST" && path.endsWith("/issues/42/comments")) {
      out.comments.push(JSON.parse(init.body as string).body);
      return Response.json({ id: 900 }, { status: 201 });
    }
    if (method === "DELETE") { out.deleted.push(Number(path.split("/").pop())); return new Response(null, { status: 204 }); }
    if (method !== "GET") { out.writes.push(`${method} ${path}`); return Response.json({}, { status: 200 }); }
    if (path === `/repos/${repo}`) return Response.json({ default_branch: "main", full_name: repo });
    if (path === `/repos/${repo}/contents/`) return Response.json([]);
    if (path.startsWith(`/repos/${repo}/contents/`)) {
      const file = decodeURIComponent(path.slice(`/repos/${repo}/contents/`.length));
      const ref = url.searchParams.get("ref");
      const text = ref === "main" ? defaultFiles[file] : undefined;
      return text === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    if (path.endsWith("/pulls/42")) return Response.json({ ...snapshot, number: 42 });
    if (path.endsWith("/pulls/42/files")) {
      const page = Number(url.searchParams.get("page") ?? "1");
      if (filePages > 1) {
        if (page < filePages) return Response.json(Array.from({ length: 100 }, (_, i) => ({ filename: `src/f${page}-${i}.ts`, status: "added", sha, changes: 1, patch: "@@ -0,0 +1 @@\n+x" })));
        return Response.json(page === filePages ? files.map((f) => ({ ...f, sha, changes: 1, patch: "@@ -0,0 +1 @@\n+{}" })) : []);
      }
      return Response.json(page === 1 ? files.map((f) => ({ ...f, sha, changes: 1, patch: "@@ -0,0 +1 @@\n+{}" })) : []);
    }
    if (path.endsWith("/issues/42/comments")) return Response.json([{ id: 77, body: `${SETUP_MARKER}\nold`, user: { type: "Bot", login: botLogin } }]);
    if (path.endsWith("/comments") || path.endsWith("/issues")) return Response.json([]);
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
  const bindings = { GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: event, GITHUB_STEP_SUMMARY: summaryPath,
    CODEHAWK_CONFIG: ".github/codehawk.json", GITHUB_TOKEN: "mock", CODEHAWK_BOT_LOGIN: botLogin };
  out.result = flows ? await flowsMain([], bindings) : await main(bindings);
  out.summary = await readFile(summaryPath, "utf8");
  return out;
}

test("the setup pull request passes with a notice while the default branch has no settings", async () => {
  const out = await run();
  assert.deepEqual(out.result, { skipped: "settings_pending" });
  assert.deepEqual(out.comments, [], "no setup comment is posted");
  assert.equal(out.prompts, 0, "no model or provider call");
  assert.deepEqual(out.writes, []);
  assert.ok(out.logs.includes(NOTICE), out.logs.join("\n"));
  assert.ok(!out.logs.some((l) => l.startsWith("::error")));
  assert.ok(out.summary.includes("This pull request adds `.github/codehawk.json`. Code Hawk reviews pull requests after it is merged."));
  assert.deepEqual(out.deleted, [77], "a stale setup comment from an earlier run is removed");
});

test("the settings file is found on a later page of the changed files", async () => {
  const out = await run({ filePages: 3 });
  assert.deepEqual(out.result, { skipped: "settings_pending" });
});

test("a reply on the setup pull request is neutral too", async () => {
  const out = await run({ event: "issue_comment" });
  assert.deepEqual(out.result, { replied: false, skipped: "settings_pending" });
  assert.deepEqual(out.comments, []);
  assert.ok(out.logs.includes(NOTICE));
});

test("a pull request that does not add the settings file still gets the setup comment", async () => {
  const out = await run({ files: [{ filename: "src/a.ts", status: "added" }] });
  assert.deepEqual(out.result, { setupProblem: "no_settings" });
  assert.equal(out.comments.length, 0, "the existing setup comment is updated, not duplicated");
  assert.ok(!out.logs.includes(NOTICE));
});

test("modifying or renaming into the settings path is not adding it", async () => {
  for (const status of ["modified", "renamed", "removed"]) {
    const out = await run({ files: [{ filename: ".github/codehawk.json", status }] });
    assert.deepEqual(out.result, { setupProblem: "no_settings" }, status);
  }
});

test("a pull request into a branch other than the default branch still gets the setup comment", async () => {
  const out = await run({ baseRef: "develop" });
  assert.deepEqual(out.result, { setupProblem: "no_settings" });
});

test("a default branch that has a settings file without a provider is not pending", async () => {
  const out = await run({ defaultFiles: { ".github/codehawk.json": "{}" } });
  assert.deepEqual(out.result, { setupProblem: "no_settings" });
});

test("the pending check never reads settings from the head ref", async () => {
  const out = await run();
  assert.deepEqual(out.result, { skipped: "settings_pending" });
  assert.ok(!out.reads.some((url) => url.includes("/contents/") && (url.includes("ref=codehawk") || url.includes(`ref=${sha}`))));
});

test("the pending file search stops at 30 pages", async () => {
  const out = await run({ filePages: 31 });
  assert.deepEqual(out.result, { setupProblem: "no_settings" });
  assert.equal(out.reads.filter((url) => url.includes("/files?")).length, 30);
  assert.ok(!out.reads.some((url) => url.includes("page=31")));
});

test("flows pull_request gets the same neutral pending result", async () => {
  const out = await run({ flows: true });
  assert.deepEqual(out.result, { skipped: "settings_pending" });
  assert.deepEqual(out.comments, []);
  assert.deepEqual(out.deleted, [77]);
  assert.equal(out.prompts, 0);
  assert.ok(out.logs.includes(NOTICE));
  assert.ok(out.summary.includes("This pull request adds `.github/codehawk.json`."));
});
