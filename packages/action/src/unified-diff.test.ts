import { test } from "vitest";
import assert from "node:assert/strict";
import { applyFilePatch, DiffError, parseUnifiedDiff } from "./unified-diff.ts";

const diff = [
  "--- a/src/total.ts",
  "+++ b/src/total.ts",
  "@@ -1,3 +1,3 @@",
  " export function total(xs: number[]) {",
  "-  return xs.reduce((a, b) => a + b, 1);",
  "+  return xs.reduce((a, b) => a + b, 0);",
  " }",
  "--- /dev/null",
  "+++ b/src/total.test.ts",
  "@@ -0,0 +1,2 @@",
  "+import { total } from \"./total\";",
  "+test(\"empty is zero\", () => expect(total([])).toBe(0));",
  "",
].join("\n");
const original = "export function total(xs: number[]) {\n  return xs.reduce((a, b) => a + b, 1);\n}\n";

test("a unified diff gives each file with its kind and hunks, and applies exactly", () => {
  const files = parseUnifiedDiff(diff);
  assert.deepEqual(files.map((f) => [f.path, f.kind]), [["src/total.ts", "modify"], ["src/total.test.ts", "add"]]);
  assert.equal(applyFilePatch(original, files[0]!), original.replace(", 1);", ", 0);"));
  assert.equal(applyFilePatch(null, files[1]!), "import { total } from \"./total\";\ntest(\"empty is zero\", () => expect(total([])).toBe(0));\n");
});

test("a hunk whose context does not match the file is refused, with no fuzz", () => {
  const [file] = parseUnifiedDiff(diff);
  assert.throws(() => applyFilePatch(original.replace("number[]", "readonly number[]"), file!), DiffError);
  assert.throws(() => applyFilePatch(null, file!), DiffError);
  assert.throws(() => applyFilePatch("already here\n", parseUnifiedDiff(diff)[1]!), DiffError);
});

test("deletes, renames, mode changes, binary patches, no-newline markers and empty diffs are refused", () => {
  const header = (a: string, b: string) => `--- ${a}\n+++ ${b}\n@@ -1 +1 @@\n-x\n+y\n`;
  for (const text of [
    "--- a/src/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n",
    `diff --git a/src/x.ts b/src/y.ts\nrename from src/x.ts\nrename to src/y.ts\n`,
    header("a/src/x.ts", "b/src/y.ts"),
    `diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n`,
    "diff --git a/a.png b/a.png\nGIT binary patch\nliteral 1\n",
    "--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-x\n+y\n\\ No newline at end of file\n",
    "",
    "not a diff at all",
  ]) assert.throws(() => parseUnifiedDiff(text), DiffError, JSON.stringify(text));
});
