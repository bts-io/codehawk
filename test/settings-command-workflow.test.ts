import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WORKFLOW_JOBS, workflowSlice, EXCHANGE_ALLOWLIST } from "../packages/worker/src/workflows.ts";

// Contract #17: the settings command workflow, its action, its token slice and its docs.

const read = (path: string) => { try { return readFileSync(new URL(`../${path}`, import.meta.url), "utf8"); } catch { return ""; } };
const workflow = read(".github/workflows/settings-command.yml");
const action = read("actions/settings-command/action.yml");
const docs = read("docs/settings-commands.md");

function job(text: string, name: string) {
  const match = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [\\w-]+:\\n|$)`).exec(text.slice(text.indexOf("\njobs:\n")));
  return match?.[1] ?? "";
}
const pins = (text: string) => [...text.matchAll(/uses: bts-io\/codehawk\/(?:actions|\.github\/workflows)\/[\w./-]+@(\S+)/g)].map((m) => m[1]!);

test("the token Worker gives settings-command.yml one row: issue_comment only, contents, pull_requests and issues write, never workflows", () => {
  const rows = WORKFLOW_JOBS.filter((row) => row.workflow === "settings-command.yml");
  assert.deepEqual(rows.map((row) => ({ ...row })), [
    { workflow: "settings-command.yml", job: "apply", events: ["issue_comment"], permissions: { contents: "write", pull_requests: "write", issues: "write" } },
  ]);
  assert.deepEqual(workflowSlice("settings-command.yml", "issue_comment"), { contents: "write", pull_requests: "write", issues: "write" });
  for (const event of ["pull_request", "pull_request_review_comment", "issues", "workflow_dispatch", "schedule", "pull_request_target"]) {
    assert.equal(workflowSlice("settings-command.yml", event), null, event);
  }
  assert.ok(!Object.hasOwn(EXCHANGE_ALLOWLIST, "workflows"));
  assert.ok(Object.isFrozen(rows[0]) && Object.isFrozen(rows[0]!.permissions) && Object.isFrozen(rows[0]!.events));
});

test("the workflow is reusable, has no repository permissions and one job that only mints the App token and runs the command", () => {
  assert.match(workflow, /^name: Code Hawk settings command\n/);
  assert.match(workflow, /^on:\n  workflow_call:\n/m);
  assert.doesNotMatch(workflow, /pull_request_target|secrets: inherit|concurrency:|actions\/checkout|cancel-in-progress/);
  assert.match(workflow, /\npermissions: \{\}\n/);
  for (const name of ["token_worker_audience", "token_worker_url", "app_id"]) assert.ok(workflow.includes(`\n      ${name}:\n`), name);
  assert.doesNotMatch(workflow, /\n      (bot_login|config_path|test_image):\n/);
  assert.doesNotMatch(workflow, /OPENAI|ANTHROPIC|GOOGLE|GATEWAY_TOKEN|CREDENTIAL_/, "no model keys reach this workflow");
  for (const name of ["CODEHAWK_PRIVATE_KEY"]) assert.match(workflow, new RegExp(`\\n      ${name}:\\n        required: false\\n`));

  const apply = job(workflow, "apply");
  assert.ok(apply, "apply job");
  assert.equal([...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/^  [\w-]+:\n/gm)].length, 1, "exactly one job");
  assert.ok(apply.includes([
    "    if: >-",
    "      github.event_name == 'issue_comment' && github.event.action == 'created' &&",
    "      github.event.comment.user.type != 'Bot' &&",
    "      !endsWith(github.event.comment.user.login, '[bot]') &&",
    "      contains(github.event.comment.body, 'settings')",
  ].join("\n")), "job condition");
  assert.match(apply, /\n    runs-on: ubuntu-24\.04\n    timeout-minutes: 5\n    permissions:\n      id-token: write\n    steps:\n/);
  assert.match(apply, /permissions: '\{"contents":"write","pull_requests":"write","issues":"write"\}'/);
  assert.match(apply, /uses: bts-io\/codehawk\/actions\/token@[0-9a-f]{40} # bot code/);
  assert.match(apply, /uses: bts-io\/codehawk\/actions\/settings-command@[0-9a-f]{40} # bot code/);
  assert.match(apply, /github-token: \$\{\{ steps\.app-token\.outputs\.token \}\}/);
  assert.match(apply, /bot-login: \$\{\{ steps\.app-token\.outputs\.app-slug \}\}\[bot\]/);
  assert.match(apply, /HAS_APP_KEY: \$\{\{ secrets\.CODEHAWK_PRIVATE_KEY != '' \}\}/);
  for (const [, ref] of workflow.matchAll(/uses: [\w.-]+\/[\w./-]+@(\S+)/g)) assert.match(ref!, /^[0-9a-f]{40}$/);
  const all = new Set([...pins(read(".github/workflows/fix-request.yml")), ...pins(workflow)]);
  assert.equal(all.size, 1, "the settings workflow pins the same bot commit as the other workflows");
});

test("the action runs the bundled entry with the token and bot login through env only", () => {
  assert.match(action, /^name: Code Hawk settings command\n/);
  for (const input of ["github-token", "bot-login"]) assert.match(action, new RegExp(`\\n  ${input}:\\n    description: [^\\n]+\\n    required: true\\n`), input);
  assert.match(action, /\n      env:\n        GITHUB_TOKEN: \$\{\{ inputs\.github-token \}\}\n        BOT_LOGIN: \$\{\{ inputs\.bot-login \}\}\n      run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/packages\/action\/dist\/settings-command\.mjs"\n/);
  for (const [, block] of action.matchAll(/run: ([^\n]*)/g)) assert.doesNotMatch(block!, /\$\{\{/);
  assert.doesNotMatch(action, /uses: /, "no other actions");
  const build = read("packages/action/scripts/build.ts");
  assert.match(build, /const ENTRIES = \[[^\]]*"settings-command"[^\]]*\] as const;/);
  assert.ok(read("packages/action/src/entries/settings-command.ts").includes('from "../settings-command.ts"'));
  assert.ok(read("packages/action/dist/settings-command.mjs").length > 0, "dist built");
});

test("the docs describe the commands, who may use them, the token slice and the caller", () => {
  for (const text of [
    "@codehawk-app settings model <provider> <model>", "@codehawk-app settings model cloudflare <account-id> <gateway-id> <upstream> <model>",
    "@codehawk-app settings job <job> <model>", "@codehawk-app settings job <job> default", "@codehawk-app settings cap <cap> <usd>",
    "@codehawk-app settings cap <cap> none", "@codehawk-app settings help", "write, maintain or admin", "first line", "edited", "fork",
    "codehawk/setup", ".github/codehawk.json", "10 settings changes", "30", "issue_comment", "contents write, pull_requests write, issues write",
    "settings-command.yml", "id-token: write", "never", "config_path",
  ]) assert.ok(docs.includes(text), text);
  assert.doesNotMatch(docs, /[\u2013\u2014]/);
  for (const path of ["docs/token-worker.md", "docs/permissions.md"]) {
    assert.ok(read(path).includes("| `settings-command.yml` | apply | issue_comment | contents write, pull_requests write, issues write |"), path);
  }
  assert.match(read("docs/configuration.md"), /settings-commands\.md/);
  assert.match(read("docs/repository-setup.md"), /uses: bts-io\/codehawk\/\.github\/workflows\/settings-command\.yml@<sha> # codehawk <version>/);
  assert.match(read("docs/workflow-inputs.md"), /settings-command\.yml/);
  assert.match(read("site/scripts/docs-map.mjs"), /\["docs\/workflows\/settings-commands", "settings-commands\.md", "Settings commands", "[^"]+"\]/);
});

test.each(["docs/settings-commands.md", "docs/repository-setup.md"])("%s explains the setup branch content and who can approve the App pull request", (path) => {
  const text = read(path);
  assert.match(text, /The App commits on top of whatever the open `codehawk\/setup` branch already holds\./);
  assert.match(text, /Since the App opens the pull request, the person who requested the change can approve it\./);
  assert.match(text, /Repositories that need a second reviewer should use CODEOWNERS or branch protection\./);
});
