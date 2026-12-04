import { test } from "vitest";
import assert from "node:assert/strict";
import { reviewAndSummarise } from "./pr-review.ts";
import { fixture, repo, head, last } from "./fixtures/since-review.ts";

test("the review reads the last reviewed sha from its own summary comment", async () => {
  const summary = `<!-- codehawk:summary -->\n<!-- codehawk:reviewed sha=${last} reviews=1 -->\nold`;
  const f = fixture({ summary });
  const result = await reviewAndSummarise({ ...f.base, areasDir: ".claude/rules", ruleChars: 6000 });
  assert.equal(result.incremental, true);
  assert.ok(f.requests.some((r) => r.path === `/repos/${repo}/compare/${last}...${head}`));
});

test("an incremental summary names its range and marks untouched files as reviewed in an earlier push", async () => {
  const summary = `<!-- codehawk:summary -->\n<!-- codehawk:reviewed sha=${last} reviews=1 -->\nold`;
  const f = fixture({ summary });
  await reviewAndSummarise({ ...f.base, areasDir: ".claude/rules", ruleChars: 6000 });
  const edit = f.requests.find((r) => r.method === "PATCH");
  assert.ok(edit, "the summary comment is edited");
  assert.ok(f.summaryBodies.length === 1);
  const body = f.summaryBodies[0];
  assert.match(body!, new RegExp(`This review covers the commits since \`${last.slice(0, 7)}\`\\.`));
  assert.match(body!, /\| `apps\/web\/src\/b\.ts` \| Reviewed in an earlier push \|/);
  assert.doesNotMatch(body!, /Not reviewed: unchanged since the last review/);
});

// #38: the summary describes the whole pull request, so a later push never drops earlier findings.
const earlier = (id: number, file: string, line: number | null, title: string) => ({ id, user: { type: "Bot", login: "codehawk-app[bot]" }, path: file, line,
  body: `Bug: [blocker] ${title}\n\nx\n\n<!-- codehawk:fp=${String(id).padStart(16, "0")} -->` });

test("an incremental summary keeps earlier findings on current lines, drops outdated ones and numbers new ones after them", async () => {
  const summary = `<!-- codehawk:summary -->\n<!-- codehawk:reviewed sha=${last} reviews=1 -->\nold`;
  const f = fixture({ summary, reviewComments: [earlier(11, "apps/web/src/b.ts", 1, "Earlier fault on b"), earlier(12, "apps/web/src/a.ts", null, "Outdated fault")] });
  await reviewAndSummarise({ ...f.base, areasDir: ".claude/rules", ruleChars: 6000 });
  const body = f.summaryBodies.at(-1)!;
  assert.match(body, /^1\. \*\*Earlier fault on b\*\* \(bug, blocker\) at `apps\/web\/src\/b\.ts:1`$/m);
  assert.match(body, /^2\. \*\*New line fault\*\* \(bug, small\) at `apps\/web\/src\/a\.ts:3`$/m);
  assert.doesNotMatch(body, /Outdated fault/);
  assert.doesNotMatch(body, /No findings on the added lines/);
});

test("the summary model reads the whole pull request diff on an incremental review", async () => {
  const summary = `<!-- codehawk:summary -->\n<!-- codehawk:reviewed sha=${last} reviews=1 -->\nold`;
  const f = fixture({ summary });
  await reviewAndSummarise({ ...f.base, areasDir: ".claude/rules", ruleChars: 6000 });
  const call = f.modelCalls.find((c) => /confidence/.test(c.messages[0]!.content))!;
  const prompt = call.messages.at(-1)!.content;
  assert.match(prompt, /apps\/web\/src\/b\.ts/);
  assert.match(prompt, /\+only/);
  assert.match(prompt, /\+one/);
});

