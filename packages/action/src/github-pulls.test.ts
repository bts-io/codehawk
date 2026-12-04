import type { Fetch } from "./github.ts";
import { test } from "vitest";
import assert from "node:assert/strict";
import { createGitHub } from "./github.ts";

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

const repo = "example/example-repo";

test("a pull request is opened as asked with a defanged title and body", async () => {
  const api = fakeApi(() => [201, { number: 7, html_url: "https://github.com/x/pull/7", node_id: "PR_7" }]);
  const github = createGitHub({ repo, token: "t", fetch: api.fetch });
  const pull = await github.createPull({ title: "Fix @alice", head: "fix/issue-1", base: "develop", body: "cc @team", draft: true });
  assert.deepEqual(pull, { number: 7, url: "https://github.com/x/pull/7", nodeId: "PR_7" });
  assert.deepEqual(api.calls[0], { method: "POST", path: `/repos/${repo}/pulls`, body: { title: "Fix @​alice", head: "fix/issue-1", base: "develop", body: "cc @​team", draft: true } });
});

test("removing a label that is already gone is not an error", async () => {
  const api = fakeApi(() => [404, { message: "Label does not exist" }]);
  const github = createGitHub({ repo, token: "t", fetch: api.fetch });
  await github.removeLabel(12, "codehawk-fix");
  assert.deepEqual(api.calls[0], { method: "DELETE", path: `/repos/${repo}/issues/12/labels/codehawk-fix`, body: undefined });
});
