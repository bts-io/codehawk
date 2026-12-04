import { test } from "vitest";
import assert from "node:assert/strict";
import { parsePatch, skipFile, reviewFile, chunkFiles, handWrittenStart, MAX_FILE_BYTES } from "./pr-diff.ts";

const config = { skipPaths: ["apps/worker/example_worker/generated/**", "apps/web/drizzle/meta/**"],
  handWritten: { paths: ["apps/web/drizzle/*.sql"], marker: "^-- Everything below this line is hand-written:" } };
const file = (filename = "apps/web/src/a.ts", patch: string | null = "@@ -1 +1,2 @@\n old\n+new") => ({ filename, patch, changes: 1, status: "modified" });

test("maps new-side added lines across replacement, context, deletion and multiple hunks", () => {
  const patch: string | null = "@@ -10,3 +10,4 @@ fn\n context\n-removed\n+replacement\n+extra\n tail\n@@ -50 +51 @@\n-old\n+new\n\\ No newline at end of file";
  const parsed = parsePatch(patch);
  assert.deepEqual(parsed.filter((r) => r.kind === "+").map((r) => r.line), [11, 12, 51]);
  assert.deepEqual(parsed.filter((r) => r.kind === " ").map((r) => r.line), [10, 13]);
  assert.equal(parsed.find((r) => r.kind === "-")!.line, null);
});

test("handles new and deleted files, omitted counts, CRLF, and code starting with plus or hunk text", () => {
  assert.deepEqual(parsePatch("@@ -0,0 +1,2 @@\r\n+++code\r\n+@@ code\r\n").map((r) => r.line), [1, 2]);
  assert.equal(parsePatch("@@ -1 +0,0 @@\n-old")[0]!.line, null);
  assert.equal(parsePatch("@@ -1 +1 @@\n-a\n+b")[1]!.line, 1);
});

test("rejects truncated hunks, excess lines, missing headers and malformed patch records", () => {
  for (const patch of ["@@ -1 +1,2 @@\n old", "@@ -0,0 +1 @@\n+a\n+b", "text", "@@ -1 +1 @@\nbad",
    "@@ -1,2 +1,2 @@\n one\n@@ -4 +4 @@\n tail"]) {
    assert.throws(() => parsePatch(patch), /diff/);
    assert.match(reviewFile(file("a.ts", patch), "source").reason!, /malformed/);
  }
});

test("skips lockfiles, generated output, binary patches, removed files and very large diffs", () => {
  for (const path of ["bun.lock", "dir/yarn.lock", "package-lock.json", "nested/package-lock.json",
    "pnpm-lock.yaml", "bun.lockb", "npm-shrinkwrap.json"]) {
    assert.equal(skipFile(file(path)), "lockfile");
  }
  for (const path of ["thing.generated.ts", "bundle.min.js", "foo.js.map"]) assert.equal(skipFile(file(path)), "generated file");
  for (const path of ["apps/worker/example_worker/generated/acm.py", "apps/web/drizzle/meta/0001_snapshot.json"]) {
    assert.equal(skipFile(file(path), config), "skipped by the repository config");
    assert.equal(skipFile(file(path)), null);
  }
  assert.equal(skipFile({ ...file(), patch: null }), "no text patch (binary or unavailable)");
  assert.equal(skipFile({ ...file(), status: "removed" }), "deleted file");
  assert.equal(skipFile({ ...file(), changes: 2001 }), "very large diff");
  assert.equal(skipFile({ ...file(), patch: "x".repeat(80_001) }), "very large diff");
  assert.equal(skipFile({ ...file(), patch: "x".repeat(6001) }), "very large diff line");
  assert.equal(skipFile(file("apps/web/src/hand-written.ts")), null);
});

test("skips large file contents and generated headers even with a small diff", () => {
  assert.equal(reviewFile(file(), "x".repeat(MAX_FILE_BYTES + 1)).reason, "very large file");
  assert.equal(reviewFile(file(), "// Automatically generated. Do not edit.\n").reason, "generated file header");
});

test("a configured split file reviews only its hand-written half even when its marker is outside the diff", () => {
  const source = "CREATE TABLE t();\n-- Everything below this line is hand-written: permissions\nGRANT SELECT ON t TO app;\n";
  assert.equal(handWrittenStart(source, config.handWritten.marker), 2);
  const migration = reviewFile(file("apps/web/drizzle/0003_example.sql", "@@ -1,3 +1,3 @@\n-CREATE TABLE old();\n+CREATE TABLE t();\n -- Everything below this line is hand-written: permissions\n-GRANT ALL ON t TO app;\n+GRANT SELECT ON t TO app;"), source, config);
  assert.deepEqual([...migration.added!], [3]);
  assert.deepEqual(migration.records!.map((r) => r.line), [3]);
  assert.equal(migration.note, "generated half omitted");
  assert.equal(migration.source, "GRANT SELECT ON t TO app;\n");
  const generatedOnly = reviewFile(file("apps/web/drizzle/0003_example.sql", "@@ -1 +1 @@\n-old\n+new"), source, config);
  assert.equal(generatedOnly.reason, "generated half only");
  const handOnly = reviewFile(file("apps/web/drizzle/0004_example.sql"), "ALTER TABLE t FORCE ROW LEVEL SECURITY;", config);
  assert.deepEqual([...handOnly.added!], [2]);
  assert.deepEqual(reviewFile(file("apps/web/drizzle/0003_example.sql", "@@ -1 +1 @@\n-old\n+new"), source).note, null);
});

test("chunks patches to a strict JSON budget and preserves every added line across large hunks", () => {
  const records = Array.from({ length: 70 }, (_, i) => ({ kind: "+", line: i + 1, text: '"\\'.repeat(40) }));
  const chunks = chunkFiles([{ file: "a.ts", records, source: "x".repeat(10_000) }], 2100);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((c) => JSON.stringify(c).length <= 2100));
  assert.deepEqual(chunks.flatMap((c) => c.flatMap((f) => f.added_lines)), records.map((r) => r.line));
  assert.ok(chunks.every((c) => c.every((f) => f.file === "a.ts" && !f.source)));
});

test("packs small files together, includes small source context, and omits deletion-only patches", () => {
  const selected = [reviewFile(file("a.ts"), "old\nnew"), reviewFile(file("b.ts"), "old\nnew")];
  const chunks = chunkFiles(selected as import("./pr-diff.ts").ReviewedFile[], 3000);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]!.length, 2);
  assert.equal(chunks[0]![0]!.source, "old\nnew");
  assert.deepEqual(chunks[0]![1]!.added_lines, [2]);
  assert.match(reviewFile(file("a.ts", "@@ -1 +0,0 @@\n-old"), "").reason!, /no added lines/);
});
