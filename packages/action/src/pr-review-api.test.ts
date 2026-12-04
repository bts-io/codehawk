import { test } from "vitest";
import assert from "node:assert/strict";
import { createGitHub, fingerprintMarker } from "./github.ts";
import { createPullReader } from "./pr-review-api.ts";
import { MAX_FILE_BYTES } from "./pr-diff.ts";

const repo = "org/repo";
const sha = "a".repeat(40);
function reader(handler: (url: URL) => unknown) {
  return createPullReader(createGitHub({ repo, token: "mock", fetch: async (url, init) => {
    assert.equal(init.method, "GET");
    const result = handler(new URL(url)) as { data?: unknown; status?: number };
    return Response.json(result.data ?? result, { status: result.status ?? 200 });
  } }), repo);
}

test("reads paginated PR files and bot comments, including outdated comments", async () => {
  const paths: string[] = [];
  const own = { user: { type: "Bot", login: "example[bot]" }, body: fingerprintMarker("abcdef0123456789"), position: null };
  const api = reader((url) => {
    paths.push(url.pathname + url.search);
    const first = url.searchParams.get("page") === "1";
    if (url.pathname.endsWith("/files")) return first ? Array(100).fill({ filename: "a.ts" }) : [{ filename: "last.ts" }];
    return first ? Array(100).fill({ user: { type: "User", login: "developer" }, body: own.body }) : [own];
  });
  assert.equal((await api.files(42)).length, 101);
  assert.deepEqual([...(await api.known(42, "example[bot]")).fingerprints], ["abcdef0123456789"]);
  assert.equal(paths.length, 4);
  assert.equal(paths[1], "/repos/org/repo/pulls/42/files?per_page=100&page=2");
  assert.equal(paths[3], "/repos/org/repo/pulls/42/comments?per_page=100&page=2");
});

test("pagination exhaustion refuses an incomplete review", async () => {
  let pages = 0;
  const api = reader(() => { pages++; return Array(100).fill({}); });
  await assert.rejects(api.files(42), /pagination limit/);
  assert.equal(pages, 30);
});

test("reads immutable blobs, never a PR URL, and classifies unavailable, binary or large files", async () => {
  const api = reader((url: { pathname: unknown; }) => {
    assert.equal(url.pathname, `/repos/org/repo/git/blobs/${sha}`);
    return { encoding: "base64", size: 5, content: Buffer.from("hello").toString("base64") };
  });
  assert.deepEqual(await api.source({ sha, raw_url: "https://attacker.invalid/secret" }), { source: "hello" });
  assert.match((await api.source({ sha: "bad" })).reason!, /immutable/);
  const large = reader(() => ({ encoding: "base64", size: MAX_FILE_BYTES + 1, content: "" }));
  assert.equal((await large.source({ sha })).reason, "very large file");
  const binary = reader(() => ({ encoding: "base64", size: 1, content: "AA==" }));
  assert.equal((await binary.source({ sha })).reason, "binary file");
  const missing = reader(() => ({ status: 404, data: { message: "not found" } }));
  assert.equal((await missing.source({ sha })).reason, "file blob unavailable");
});
