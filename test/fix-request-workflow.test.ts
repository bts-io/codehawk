import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => { try { return readFileSync(new URL(path, import.meta.url), "utf8"); } catch { return ""; } };
const workflow = read("../.github/workflows/fix-request.yml");
const action = read("../actions/fix-request/action.yml");
const docs = read("../docs/fix-requests.md");
const steps = action.split(/\n    - /).slice(1);
const step = (stage: string) => steps.find((s) => s.includes(`packages/action/dist/fix-request.mjs" ${stage}`)) ?? "";

/** One job of the workflow, from its key to the next job key. */
function job(name: string) {
  const match = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [\\w-]+:\\n|$)`).exec(workflow);
  return match?.[1] ?? "";
}

test("the fix-request action has resolve, fix and publish stages, and only fix gets inference and no GitHub token at all", () => {
  for (const stage of ["resolve", "fix", "publish"]) {
    assert.ok(step(stage), `stage ${stage}`);
    assert.match(step(stage), new RegExp(`if: inputs\\.stage == '${stage}'`));
  }
  for (let n = 1; n <= 8; n++) assert.ok(step("fix").includes(`CODEHAWK_CREDENTIAL_${n}: \${{ inputs.credential-${n} }}`));
  assert.match(step("fix"), /CODEHAWK_TEST_IMAGE: \$\{\{ inputs\.test-image \}\}/);
  assert.doesNotMatch(step("fix"), /GITHUB_TOKEN/);
  for (const stage of ["resolve", "publish"]) assert.doesNotMatch(step(stage), /INFERENCE|CREDENTIAL_|TEST_IMAGE/);
  assert.match(step("resolve"), /GITHUB_TOKEN: \$\{\{ inputs\.github-token \}\}/);
  assert.match(step("publish"), /GITHUB_TOKEN: \$\{\{ inputs\.github-token \}\}/);
  for (const [, block] of action.matchAll(/run: ([^\n]*(?:\n {8}[^\n]*)*)/g)) assert.doesNotMatch(block!, /\$\{\{/);
  for (const [, ref] of action.matchAll(/uses: [\w.-]+\/[\w./-]+@(\S+)/g)) assert.match(ref!, /^[0-9a-f]{40}$/);
  assert.match(action, /retention-days: 1/);
});

test("the fix-request workflow is reusable, splits resolve, fix and publish, and only publish holds a write token", () => {
  assert.match(workflow, /^on:\n  workflow_call:\n/m);
  assert.doesNotMatch(workflow, /pull_request_target|secrets: inherit/);
  for (const [, ref] of workflow.matchAll(/uses: [\w.-]+\/[\w./-]+@(\S+)/g)) assert.match(ref!, /^[0-9a-f]{40}$/);
  const resolve = job("resolve");
  const fix = job("fix");
  const publish = job("publish");
  assert.ok(resolve && fix && publish);

  assert.doesNotMatch(resolve, /actions\/checkout|create-github-app-token|actions\/token@|: write|inference|CREDENTIAL/i, "resolve reads the API only");
  for (const permission of ["contents: read", "pull-requests: read", "checks: read", "actions: read"]) assert.ok(resolve.includes(permission), permission);

  assert.match(fix, /needs: resolve/);
  assert.match(fix, /needs\.resolve\.outputs\.accepted == 'true'/);
  assert.match(fix, /ref: \$\{\{ needs\.resolve\.outputs\.head_sha \}\}/);
  assert.match(fix, /persist-credentials: false/);
  assert.match(fix, /contents: read/);
  assert.doesNotMatch(fix, /create-github-app-token|actions\/token@|: write|github-token/);

  assert.match(publish, /needs: \[resolve, fix\]/);
  assert.match(publish, /permissions:\n      id-token: write\n/);
  assert.match(publish, /actions\/token@[0-9a-f]{40}/);
  assert.doesNotMatch(publish, /actions\/checkout|inference|CREDENTIAL|test-image/i);
  assert.match(workflow, /concurrency:\n\s+group: fix-request-\$\{\{ github\.event\.issue\.number \|\| github\.event\.pull_request\.number \}\}-\$\{\{ github\.event\.comment\.id \}\}\n\s+cancel-in-progress: false\n/);
});

test("the maintainer commands, permissions, evidence and boundaries are documented", () => {
  for (const text of ["@codehawk-app fix", "fix finding <number>", "fix check <id>", "write, maintain or admin", "fork", "draft",
    "failed before", "No code was changed", "never merges", "actions: read", "checks: read", "issue_comment",
    "pull_request_review_comment", "job id"]) {
    assert.ok(docs.includes(text), text);
  }
  assert.match(read("../docs/fix-issues.md"), /fix-requests\.md/);
});

test("the workflow takes the bot login and a required digest-pinned test image, and the named secrets", () => {
  assert.match(workflow, /\n      bot_login:\n(?:        [^\n]*\n)*?        required: true/);
  assert.match(workflow, /\n      test_image:\n(?:        [^\n]*\n)*?        required: true/);
  for (const name of ["app_id", "config_path"]) assert.ok(workflow.includes(`      ${name}:`), name);
  assert.ok(workflow.includes("CODEHAWK_PRIVATE_KEY"));
  for (let n = 1; n <= 8; n++) assert.ok(workflow.includes(`CODEHAWK_CREDENTIAL_${n}`), `credential ${n}`);
});

test("only comments from people that mention someone reach the resolve job, and the fix job holds no write secret", () => {
  const resolve = job("resolve");
  assert.ok(resolve.includes("github.event.comment.user.type != 'Bot' && contains(github.event.comment.body, '@')"));
  const fix = job("fix");
  assert.match(fix, /CREDENTIAL_1/);
  assert.match(fix, /test-image: \$\{\{ inputs\.test_image \}\}/);
  assert.doesNotMatch(fix, /github-token|PRIVATE_KEY/);
  assert.match(job("publish"), /if: always\(\) && needs\.resolve\.outputs\.post == 'true'/);
});

test("publish checks for a token route, skips cleanly without it, and passes the App bot login", () => {
  const publish = job("publish");
  assert.match(publish, /id: key/);
  assert.match(publish, /id: app-token/);
  assert.match(publish, /steps\.key\.outputs\.present == 'true'/);
  assert.match(publish, /app-bot-login: \$\{\{ steps\.app-token\.outputs\.app-slug \}\}\[bot\]/);
  assert.match(publish, /no Code Hawk token is available here, no reply is possible/);
  assert.match(publish, /exit 0/);
});

test("publish asks for the App key only through env, skips cleanly without it, and passes the App bot login", () => {
  const publish = job("publish");
  assert.match(publish, /HAS_APP_KEY: \$\{\{ secrets\.CODEHAWK_PRIVATE_KEY != '' \}\}/);
  assert.match(publish, /private-key: \$\{\{ secrets\.CODEHAWK_PRIVATE_KEY \}\}/);
  assert.match(publish, /steps\.key\.outputs\.present == 'true'/);
  assert.match(publish, /app-bot-login: \$\{\{ steps\.app-token\.outputs\.app-slug \}\}\[bot\]/);
  assert.match(publish, /no Code Hawk token is available here, no reply is possible/);
  assert.match(publish, /exit 0/);
});

test("the action moves the request and the fix record between jobs as one-day artifacts", () => {
  assert.match(action, /name: codehawk-fix-request\n/);
  assert.match(action, /name: codehawk-fix-request-record/);
  assert.match(action, /if-no-files-found: ignore/);
  const uploads = steps.filter((s) => s.includes("upload-artifact@"));
  const downloads = steps.filter((s) => s.includes("download-artifact@"));
  assert.ok(uploads.length >= 2, "request and record uploads");
  assert.ok(downloads.length >= 2, "fix and publish downloads");
  for (const upload of uploads) assert.match(upload, /retention-days: 1/);
  assert.ok(uploads.some((s) => /codehawk-fix-request-record/.test(s) && /if: always\(\)/.test(s)));
  const publishDownloads = downloads.filter((s) => /inputs\.stage == 'publish'/.test(s));
  assert.ok(publishDownloads.length >= 2);
  for (const download of publishDownloads) assert.match(download, /continue-on-error: true/);
  assert.ok(downloads.some((s) => /inputs\.stage == 'fix'/.test(s)));
  assert.match(step("publish"), /APP_BOT_LOGIN: \$\{\{ inputs\.app-bot-login \}\}/);
});
