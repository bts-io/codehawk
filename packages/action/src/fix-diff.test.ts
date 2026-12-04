import { test } from "vitest";
import assert from "node:assert/strict";
import { DENY_PATHS, diffProblems, testCommandFor } from "./fix-diff.ts";

const testCommands = [{ paths: ["**/*.test.ts"], run: ["npx", "vitest", "run"] }, { paths: ["apps/worker/tests/**"], run: [".venv/bin/pytest"] }];
const file = (path: string, kind = "modify") => ({ path, kind, hunks: [] });
const good = [file("src/total.ts"), file("src/total.test.ts", "add")];

test("a fix with a test file and a source file inside the repository passes", () => {
  assert.deepEqual(diffProblems(good, { testCommands }), []);
  assert.deepEqual(testCommandFor("src/total.test.ts", testCommands), ["npx", "vitest", "run"]);
  assert.deepEqual(testCommandFor("apps/worker/tests/test_rfm.py", testCommands), [".venv/bin/pytest"]);
  assert.equal(testCommandFor("src/total.ts", testCommands), null);
});

test("workflow files, bot config, package manifests, lockfiles and paths outside the checkout are refused by path", () => {
  assert.ok(DENY_PATHS.includes(".github/**"));
  for (const path of [".github/workflows/ci.yml", ".github/codehawk.json", ".github/actions/setup/action.yml", "package.json",
    "apps/web/package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", ".npmrc", "apps/web/.npmrc",
    ".gitattributes", ".gitmodules", ".husky/pre-commit", ".git/config", "../outside.ts", "/etc/passwd", "src/../../x.ts", ""]) {
    const problems = diffProblems([file("src/total.ts"), file("src/total.test.ts"), file(path)], { testCommands });
    assert.ok(problems.some((p) => p.includes(`"${path}"`)), `${path}: ${problems.join("; ")}`);
  }
  const extra = diffProblems([...good, file("apps/web/drizzle/0001.sql")], { testCommands, denyPaths: ["apps/web/drizzle/**"] });
  assert.match(extra.join(), /apps\/web\/drizzle\/0001\.sql/);
});

test("a fix needs a test the commands can run and a change outside tests, within the file limit", () => {
  assert.match(diffProblems([file("src/total.ts")], { testCommands }).join(), /test/);
  assert.match(diffProblems([file("src/total.test.ts")], { testCommands }).join(), /outside the tests/);
  const many = Array.from({ length: 11 }, (_, i) => file(`src/f${i}.ts`)).concat(file("src/total.test.ts"));
  assert.match(diffProblems(many, { testCommands }).join(), /at most 10 files/);
  assert.match(diffProblems([file("src/a.ts"), file("src/a.ts"), file("src/total.test.ts")], { testCommands }).join(), /twice/);
});
