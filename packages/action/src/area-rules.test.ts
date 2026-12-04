import { test } from "vitest";
import assert from "node:assert/strict";
import { createGitHub } from "./github.ts";
import { loadAreaRules, rulesFor, rulesPrompt, contextUsedLine } from "./area-rules.ts";

const repo = "example/example-repo";
const sha = "b".repeat(40);
const deploy = "---\npaths:\n  - \"fly.*.toml\"\n  - \".github/workflows/**\"\n---\n# Deploy\nEvery job carries a name.\n";
const auth = "---\npaths:\n  - \"apps/web/src/lib/auth/**\"\n---\n# Auth\nrequireSession enforces the second factor.\n";
const noPaths = "# Notes\nNo front matter here.\n";

function api(files: Record<string, string> = { "deploy.md": deploy, "auth-onboarding.md": auth, "notes.md": noPaths, "README.txt": "x" }, { status = 200 } = {}) {
  const requests: { method: string|undefined; path: string; ref: string|null; }[] = [];
  const github = createGitHub({ repo, token: "mock", fetch: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    requests.push({ method: init!.method, path: pathname, ref: searchParams.get("ref") });
    if (status !== 200) return new Response("{}", { status });
    if (pathname === `/repos/${repo}/contents/.claude/rules`) {
      return Response.json(Object.keys(files).map((name) => ({ type: "file", name, path: `.claude/rules/${name}` })));
    }
    const name = pathname.split("/").at(-1)!;
    if (pathname.startsWith(`/repos/${repo}/contents/.claude/rules/`) && files[name] !== undefined) {
      return Response.json({ type: "file", encoding: "base64", content: Buffer.from(files[name]!).toString("base64") });
    }
    throw new Error(`unexpected API request ${pathname}`);
  } });
  return { github, requests };
}

test("area rules are read at the trusted sha through the API, markdown files with paths only", async () => {
  const { github, requests } = api();
  const rules = await loadAreaRules({ github, repo, sha, dir: ".claude/rules" });
  assert.deepEqual(rules.map((r) => [r.path, r.globs]), [
    [".claude/rules/auth-onboarding.md", ["apps/web/src/lib/auth/**"]],
    [".claude/rules/deploy.md", ["fly.*.toml", ".github/workflows/**"]],
  ]);
  assert.match(rules[1]!.text, /Every job carries a name/);
  assert.ok(requests.every((r) => r.method === "GET" && r.ref === sha));
  assert.equal(requests.some((r) => r.path.endsWith("README.txt")), false);
});

test("a missing rules folder means no area rules, not a failed review", async () => {
  const { github } = api({}, { status: 404 });
  assert.deepEqual(await loadAreaRules({ github, repo, sha, dir: ".claude/rules" }), []);
});

test("rules are picked by the changed paths their globs match", () => {
  const rules = [
    { path: ".claude/rules/deploy.md", globs: [".github/workflows/**"], text: "deploy" },
    { path: ".claude/rules/auth-onboarding.md", globs: ["apps/web/src/lib/auth/**"], text: "auth" },
  ];
  assert.deepEqual(rulesFor([".github/workflows/pr-review.yml"], rules).map((r) => r.path), [".claude/rules/deploy.md"]);
  assert.deepEqual(rulesFor(["apps/web/src/lib/auth/session.ts", ".github/workflows/ci.yml"], rules).map((r) => r.path),
    [".claude/rules/auth-onboarding.md", ".claude/rules/deploy.md"]);
  assert.deepEqual(rulesFor(["README.md"], rules), []);
});

test("the rules prompt names each file, stays within its character budget and is empty without rules", () => {
  const rules = [
    { path: ".claude/rules/deploy.md", globs: [], text: "D".repeat(5000) },
    { path: ".claude/rules/auth-onboarding.md", globs: [], text: "A".repeat(5000) },
  ];
  const prompt = rulesPrompt(rules, 3000);
  assert.ok(prompt.length <= 3000);
  assert.match(prompt, /\.claude\/rules\/deploy\.md/);
  assert.match(prompt, /\.claude\/rules\/auth-onboarding\.md/);
  assert.match(prompt, /A{100}/);
  assert.match(prompt, /D{100}/);
  assert.match(prompt, /"rule"/);
  assert.equal(rulesPrompt([], 3000), "");
  assert.equal(rulesPrompt(rules, 0), "");
});

test("the context line cites the rule file and links its source at the reviewed sha", () => {
  assert.equal(contextUsedLine(repo, sha, ".claude/rules/deploy.md"),
    `**Context used:** .claude/rules/deploy.md ([source](https://github.com/${repo}/blob/${sha}/.claude/rules/deploy.md))`);
});
