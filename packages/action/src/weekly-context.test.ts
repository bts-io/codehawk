import { test } from "vitest";
import assert from "node:assert/strict";
import { fakeGit } from "./fixtures/fake-git.ts";
import { areaScope, buildAreaContext, isoWeek, numbered, numberedSections, orderFiles, pickArea, rulePaths } from "./weekly-context.ts";

const RULE = `---
paths:
  - "apps/web/src/lib/auth/**"
  - "apps/web/src/app/(auth)/**"
---

# Auth rules

- Owners change through \`transferOwnership\` in \`ownership.ts\`.
`;
const sha = "a".repeat(40);

test("isoWeek follows ISO 8601, so the first days of January can belong to the year before", () => {
  assert.equal(isoWeek(new Date("2026-11-15T22:00:00Z")), 46);
  assert.equal(isoWeek(new Date("2027-01-01T00:00:00Z")), 53);
  assert.equal(isoWeek(new Date("2026-01-01T00:00:00Z")), 1);
});

test("pickArea rotates the rule files by ISO week and takes an override only when the rule exists", () => {
  const areas = ["tenancy-db", "auth-onboarding", "ml"];
  assert.equal(pickArea({ areas, date: new Date("2026-11-15T22:00:00Z") }), "ml");
  assert.equal(pickArea({ areas, date: new Date("2026-11-22T22:00:00Z") }), "tenancy-db");
  assert.equal(pickArea({ areas, override: " ml " }), "ml");
  assert.throws(() => pickArea({ areas, override: "nope" }), /No rule file \.claude\/rules\/nope\.md/);
  assert.throws(() => pickArea({ areas, override: "nope", areasDir: "docs/areas" }), /No rule file docs\/areas\/nope\.md/);
  assert.throws(() => pickArea({ areas: [], areasDir: "docs/areas" }), /no rule files in docs\/areas/);
});

test("rulePaths reads the front matter list only", () => {
  assert.deepEqual(rulePaths(RULE), ["apps/web/src/lib/auth/**", "apps/web/src/app/(auth)/**"]);
  assert.deepEqual(rulePaths("# no front matter\n  - x"), []);
});

test("orderFiles keeps changed files first, then files the rule names, then source, then tests", () => {
  const files = ["a/z.ts", "a/ownership.ts", "a/b.test.ts", "a/big.ts", "a/new.ts"];
  assert.deepEqual(orderFiles({ files, changed: ["a/new.ts", "gone.ts"], ruleText: RULE }),
    ["a/new.ts", "a/ownership.ts", "a/big.ts", "a/z.ts", "a/b.test.ts"]);
});

test("among the other source files the most recently changed come first, and tests still come last", () => {
  const files = ["a/old.ts", "a/new.ts", "a/fresh.test.ts"];
  const lastChanged = new Map([["a/old.ts", 100], ["a/new.ts", 300], ["a/fresh.test.ts", 900]]);
  assert.deepEqual(orderFiles({ files, changed: [], ruleText: "", lastChanged }), ["a/new.ts", "a/old.ts", "a/fresh.test.ts"]);
});

test("numbered prints each line with its number between markers", () => {
  assert.equal(numbered("x.ts", "a\nb\n"), "=== x.ts (2 lines) ===\n1  a\n2  b\n=== end of x.ts ===");
});

test("buildAreaContext repeats the rules in bounded prompts and covers every eligible file", () => {
  const git = fakeGit(
    {
      ".claude/rules/auth-onboarding.md": RULE,
      "CLAUDE.md": "# Example",
      "apps/web/src/lib/auth/ownership.ts": "export const x = 1;\n",
      "apps/web/src/lib/auth/huge.ts": "y\n".repeat(5000),
      "apps/web/src/lib/auth/logo.png": "png",
      "apps/web/src/lib/auth/blob.bin": "a\u0000b",
      "apps/web/src/app/(auth)/page.tsx": "page\n",
    },
    { changed: ["apps/web/src/app/(auth)/page.tsx"] },
  );
  const ctx = buildAreaContext({ area: "auth-onboarding", sha, git, budgetTokens: 200, projectRulesFile: "CLAUDE.md" });
  assert.deepEqual(ctx.changed, ["apps/web/src/app/(auth)/page.tsx"]);
  assert.deepEqual(ctx.files, ["apps/web/src/app/(auth)/page.tsx", "apps/web/src/lib/auth/ownership.ts", "apps/web/src/lib/auth/huge.ts"]);
  assert.deepEqual([...new Set(ctx.batches.flat().map((s) => s.file))], ctx.files);
  const sections = ctx.batches.flat().filter((s) => s.file.endsWith("huge.ts"));
  assert.equal(sections[0]!.first, 1);
  for (let i = 1; i < sections.length; i++) assert.equal(sections[i]!.first, sections[i - 1]!.last + 1);
  assert.equal(sections.at(-1)!.last, 5000);
  for (const batch of ctx.batches) {
    const prompt = ctx.header + batch.map((s) => s.text).join("\n\n");
    assert.ok(prompt.length <= ctx.budgetChars);
    assert.match(prompt, /## CLAUDE\.md \(the project's rules\)\n\n# Example/);
    assert.match(prompt, /## \.claude\/rules\/auth-onboarding\.md \(this area's rules\)/);
  }
  const bare = buildAreaContext({ area: "auth-onboarding", sha, git, budgetTokens: 200 });
  assert.doesNotMatch(bare.header, /CLAUDE\.md|# Example/);
});

test("numberedSections supplies every character of a long line without breaking Unicode pairs", () => {
  const line = "ab🙂".repeat(200);
  const sections = [...numberedSections("x.json", `before\n${line}\nafter\n`, 120)];
  const fragments = sections.filter((s) => s.first === 2);
  assert.ok(fragments.length > 1);
  assert.equal(fragments.map((s) => s.text.split("\n")[1]!.slice(3)).join(""), line);
  assert.match(sections[0]!.text, /1  before/);
  assert.match(sections.at(-1)!.text, /3  after/);
  for (const s of sections) {
    assert.ok(s.text.length <= 120);
    assert.doesNotMatch(s.text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  }
});

test("buildAreaContext refuses an area whose rule is missing or names no paths", () => {
  assert.throws(() => buildAreaContext({ area: "x", sha, git: fakeGit({}) }), /does not exist/);
  const git = fakeGit({ ".claude/rules/x.md": "# no paths" });
  assert.throws(() => buildAreaContext({ area: "x", sha, git }), /names no paths/);
});

test("data files and excluded paths are left out and listed apart, and the scope changes with the exclusions", () => {
  const git = fakeGit({
    ".claude/rules/auth-onboarding.md": RULE,
    "apps/web/src/lib/auth/ownership.ts": "export const x = 1;\n",
    "apps/web/src/lib/auth/rows.csv": "a,b\n",
    "apps/web/src/lib/auth/rows.TSV": "a\tb\n",
    "apps/web/src/lib/auth/cases.jsonl": "{}\n",
    "apps/web/src/lib/auth/meta/0001_snapshot.json": "{}\n",
    "apps/web/src/lib/auth/logo.png": "png",
  });
  const excludePaths = ["apps/web/src/lib/auth/meta/**"];
  const ctx = buildAreaContext({ area: "auth-onboarding", sha, git, excludePaths });
  assert.deepEqual(ctx.files, ["apps/web/src/lib/auth/ownership.ts"]);
  assert.deepEqual(ctx.excluded.sort(), ["apps/web/src/lib/auth/cases.jsonl", "apps/web/src/lib/auth/meta/0001_snapshot.json",
    "apps/web/src/lib/auth/rows.TSV", "apps/web/src/lib/auth/rows.csv"]);
  assert.notEqual(areaScope({ area: "auth-onboarding", sha, git }).scope, ctx.scope);
  assert.equal(areaScope({ area: "auth-onboarding", sha, git, excludePaths }).scope, ctx.scope);
});

test("files still to review come first in priority order, then the reviewed ones in the same order", () => {
  const git = fakeGit({
    ".claude/rules/auth-onboarding.md": RULE,
    "apps/web/src/lib/auth/ownership.ts": "o\n",
    "apps/web/src/lib/auth/a.ts": "a\n",
    "apps/web/src/lib/auth/b.ts": "b\n",
    "apps/web/src/lib/auth/c.test.ts": "t\n",
  });
  const all = buildAreaContext({ area: "auth-onboarding", sha, git });
  assert.deepEqual(all.files, ["apps/web/src/lib/auth/ownership.ts", "apps/web/src/lib/auth/a.ts", "apps/web/src/lib/auth/b.ts", "apps/web/src/lib/auth/c.test.ts"]);
  assert.deepEqual(all.todo, all.files);
  const resumed = buildAreaContext({ area: "auth-onboarding", sha, git, todo: new Set(["apps/web/src/lib/auth/c.test.ts", "apps/web/src/lib/auth/b.ts", "gone.ts"]) });
  assert.deepEqual(resumed.files, ["apps/web/src/lib/auth/b.ts", "apps/web/src/lib/auth/c.test.ts", "apps/web/src/lib/auth/ownership.ts", "apps/web/src/lib/auth/a.ts"]);
  assert.deepEqual(resumed.todo, ["apps/web/src/lib/auth/b.ts", "apps/web/src/lib/auth/c.test.ts"]);
});
