import { test } from "vitest";
import assert from "node:assert/strict";
import { reviewPull } from "./pr-review.ts";
import { fixture, repo, head, last, fileA, fileB, entriesOf, sinceFiles } from "./fixtures/since-review.ts";

test("with a last reviewed sha only lines added since then are offered and commented on", async () => {
  const f = fixture();
  const result = await reviewPull({ ...f.base, since: last });
  assert.equal(result.incremental, true);
  const entries = f.modelCalls.flatMap(entriesOf);
  assert.deepEqual(entries.map((e) => [e.file, e.added_lines]), [[fileA, [3, 4]]]);
  assert.equal(result.posted, 1);
  assert.ok(f.requests.some((r) => r.path === `/repos/${repo}/compare/${last}...${head}`));
  assert.match(f.logs.join("\n"), /unchanged since the last review/);
});

test("nothing new since the last review means no model call", async () => {
  const f = fixture({ compare: { status: "identical", files: [] } });
  const result = await reviewPull({ ...f.base, since: last });
  assert.equal(f.modelCalls.length, 0);
  assert.equal(result.posted, 0);
  assert.match(f.logs.join("\n"), /nothing new since/);
});

test("a rewritten history, a missing sha, a huge compare or a patchless file falls back to a full review", async () => {
  for (const [label, options] of [
    ["diverged", { compare: { status: "diverged", files: sinceFiles } }],
    ["behind", { compare: { status: "behind", files: [] } }],
    ["missing sha", { compareStatus: 404 }],
    ["300 files", { compare: { status: "ahead", files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts`, status: "added", patch: "@@ -0,0 +1 @@\n+x" })) } }],
    ["no patch", { compare: { status: "ahead", files: [{ filename: fileA, status: "modified" }] } }],
  ] as const) {
    const f = fixture(options as Parameters<typeof fixture>[0]);
    const result = await reviewPull({ ...f.base, since: last });
    assert.equal(result.incremental, false, label);
    const entries = f.modelCalls.flatMap(entriesOf);
    assert.deepEqual(entries.map((e) => [e.file, e.added_lines]), [[fileA, [1, 2, 3, 4]], [fileB, [1]]], label);
    assert.match(f.logs.join("\n"), /full review/, label);
  }
});

test("no last reviewed sha, or the head itself, reviews everything without a compare call", async () => {
  for (const since of [null, undefined, "not-a-sha", head]) {
    const f = fixture();
    const result = await reviewPull({ ...f.base, since });
    assert.equal(f.requests.some((r) => r.path.includes("/compare/")), false);
    if (since === head) assert.equal(f.modelCalls.length, 0);
    else assert.equal(result.incremental, false);
  }
});
