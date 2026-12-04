import type { Fetch } from "./github.ts";
import { test } from "vitest";
import assert from "node:assert/strict";
import { createGitHub } from "./github.ts";

const repo = "example/example-repo";

test("a reply in a review thread posts to the thread's replies endpoint with a defanged body", async () => {
  const calls = [] as unknown[];
  const fetch: Fetch = async (url, init) => {
    calls.push({ method: init.method, path: url.replace("https://api.github.com", ""), body: JSON.parse(init.body as string) });
    return Response.json({ id: 9, html_url: "u" }, { status: 201 });
  };
  const result = await createGitHub({ repo, token: "t", fetch }).replyToReviewComment(42, 100, "ask @alice");
  assert.deepEqual(result, { id: 9, url: "u" });
  assert.deepEqual(calls, [{ method: "POST", path: `/repos/${repo}/pulls/42/comments/100/replies`, body: { body: "ask @​alice" } }]);
});

test("a review comment with a start line is posted as a range on the new side", async () => {
  const calls: { comments: unknown[] }[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push(JSON.parse(init.body as string));
    return Response.json({ id: 1, html_url: "r" }, { status: 201 });
  };
  await createGitHub({ repo, token: "t", fetch }).createReview({ pull: 42, commitId: "a".repeat(40), body: "b",
    comments: [{ path: "a.ts", line: 12, startLine: 11, body: "x" }, { path: "a.ts", line: 5, body: "y" }] });
  assert.deepEqual(calls[0]!.comments, [
    { path: "a.ts", line: 12, side: "RIGHT", start_line: 11, start_side: "RIGHT", body: "x" },
    { path: "a.ts", line: 5, side: "RIGHT", body: "y" },
  ]);
});
