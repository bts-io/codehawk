import type { Fetch } from "./github.ts";
import { test } from "vitest";
import assert from "node:assert/strict";
import { createGitHub } from "./github.ts";

const repo = "example/example-repo";

function fakeApi(handler: (method: string, path: string, body: Record<string, unknown> | undefined) => [number, unknown]) {
  const calls: { method: string; path: string; body: Record<string, unknown> | undefined; headers?: RequestInit["headers"] | undefined }[] = [];
  const fetch: Fetch = async (url, init) => {
    const path = url.replace("https://api.github.com", "");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method: init.method!, path, body });
    const [status, data] = handler(init.method!, path, body);
    return new Response(data === undefined ? "" : JSON.stringify(data), { status });
  };
  return { calls, fetch };
}

test("issue comments on a pull request are read page by page until a short page", async () => {
  const { calls, fetch } = fakeApi((method, path) => {
    const page = Number(/[?&]page=(\d+)/.exec(path)![1]);
    return [200, Array.from({ length: page === 1 ? 100 : 3 }, (_, i) => ({ id: page * 1000 + i }))];
  });
  const comments = await createGitHub({ repo, token: "t", fetch }).listIssueComments(42);
  assert.equal(comments.length, 103);
  assert.deepEqual(calls.map((c) => c.path), [
    `/repos/${repo}/issues/42/comments?per_page=100&page=1`,
    `/repos/${repo}/issues/42/comments?per_page=100&page=2`,
  ]);
});

test("editing a comment patches it in place and defangs the body", async () => {
  const { calls, fetch } = fakeApi(() => [200, { id: 7, html_url: "u" }]);
  const result = await createGitHub({ repo, token: "t", fetch }).updateComment(7, "cc @alice");
  assert.deepEqual(result, { id: 7, url: "u" });
  assert.deepEqual(calls, [{ method: "PATCH", path: `/repos/${repo}/issues/comments/7`, body: { body: "cc @​alice" } }]);
});
