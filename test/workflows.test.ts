import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const names = ["pr-scan", "pr-review", "weekly-review", "fix-request", "fix-issues", "browser-flows", "preview-flows", "settings-command"];
const workflows = Object.fromEntries(names.map((n) => [n, readFileSync(new URL(`../.github/workflows/${n}.yml`, import.meta.url), "utf8")]));
const actions = ["pr-review", "weekly-review", "flows", "token", "related-token", "settings-command"].map((n) => readFileSync(new URL(`../actions/${n}/action.yml`, import.meta.url), "utf8"));

/** The `run:` blocks of a workflow or action, each as its text. */
function runBlocks(text: string) {
  const blocks = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(?:- )?run: ?(.*)$/.exec(lines[i]!);
    if (!match?.[2]) continue;
    const indent = match[1]!.length;
    const body = [match[2]];
    while (i + 1 < lines.length && (lines[i + 1]!.trim() === "" || lines[i + 1]!.search(/\S/) > indent)) body.push(lines[++i]!);
    blocks.push(body.join("\n"));
  }
  return blocks;
}

test("all three workflows are reusable and never run on pull_request_target or inherit secrets", () => {
  for (const [name, text] of Object.entries(workflows)) {
    assert.match(text, /^on:\n  workflow_call:\n/m, name);
    assert.doesNotMatch(text, /pull_request_target|secrets: inherit/, name);
  }
});

test("every action is pinned by a full commit sha", () => {
  for (const text of [...Object.values(workflows), ...actions]) {
    for (const [, ref] of text.matchAll(/uses: [\w.-]+\/[\w./-]+@(\S+)/g)) assert.match(ref!, /^[0-9a-f]{40}$/);
  }
});

test("no run step interpolates an expression, values reach scripts through env only", () => {
  for (const text of [...Object.values(workflows), ...actions]) {
    for (const block of runBlocks(text)) assert.doesNotMatch(block, /\$\{\{/);
  }
});

test("every bot action reference in every workflow runs this repository's code at one pinned commit that exists here", () => {
  const found = Object.values(workflows).flatMap((text) =>
    [...text.matchAll(/uses: bts-io\/codehawk\/actions\/[\w./-]+@(\S+)/g)].map((match) => match[1]));
  assert.ok(found.length > 0, "no Code Hawk action reference found");
  for (const ref of found) assert.match(ref!, /^[0-9a-f]{40}$/);
  const pins = [...new Set(found)];
  assert.equal(pins.length, 1, `Code Hawk action references use different pins: ${pins.join(", ")}`);
  let known = true;
  try {
    execFileSync("git", ["cat-file", "-e", `${pins[0]}^{commit}`], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore" });
  } catch {
    known = false;
  }
  const shallow = (() => {
    try {
      return execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" }).trim() === "true";
    } catch {
      return true;
    }
  })();
  if (shallow) return;
  assert.ok(known, `${pins[0]} is not a commit in this repository`);
  const unchanged = (() => {
    try {
      execFileSync("git", ["diff", "--quiet", pins[0]!, "HEAD", "--", "actions", "packages/action", "packages/shared", "package.json", "bun.lock"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  assert.ok(unchanged, `actions, packages/action, packages/shared, package.json or bun.lock changed after ${pins[0]}: move the action pins to the new commit`);
});

test("the actions run the bot from their own checkout of this repository", () => {
  assert.match(actions[0]!, /run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/packages\/action\/dist\/pr-review\.mjs"/);
  assert.match(actions[1]!, /run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/packages\/action\/dist\/weekly\.mjs"/);
  assert.match(actions[2]!, /run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/packages\/action\/dist\/flows\.mjs"/);
});

test("each job sets its own least-privilege permissions", () => {
  assert.match(workflows["pr-scan"]!, /^permissions: \{\}$/m);
  assert.equal([...workflows["pr-scan"]!.matchAll(/    permissions:\n      id-token: write\n/g)].length, 2);
  assert.match(workflows["pr-review"]!, /    permissions:\n      contents: read\n      id-token: write\n    steps:/);
  assert.match(workflows["weekly-review"]!, /    permissions:\n      contents: read\n      issues: read\n      id-token: write\n    steps:/);
  assert.match(workflows["weekly-review"]!, /permissions: '{"contents":"read","issues":"write"}'/);
  assert.doesNotMatch(workflows["weekly-review"]!, /owner:|repositories:/);
});
