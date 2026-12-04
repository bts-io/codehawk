import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../.github/workflows/pr-review.yml", import.meta.url), "utf8");
const action = readFileSync(new URL("../actions/pr-review/action.yml", import.meta.url), "utf8");
const reviewJob = workflow.slice(workflow.indexOf("\n  review:\n"), workflow.indexOf("\n  reply:\n"));

test("review workflow is reusable, gates drafts and bot authors, and checks out the full immutable base", () => {
  assert.match(workflow, /^on:\n  workflow_call:\n/m);
  assert.match(workflow, /github\.event_name == 'pull_request'/);
  assert.match(workflow, /!github\.event\.pull_request\.draft/);
  assert.match(workflow, /github\.event\.pull_request\.user\.type != 'Bot'/);
  assert.doesNotMatch(workflow, /pull_request_target|npm (?:ci|install)|github\.head_ref|secrets: inherit/);
  assert.match(workflow, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.doesNotMatch(reviewJob, /sparse-checkout/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /timeout-minutes: 15/);
});

test("workflow gives the default token read-only contents and posting uses the scoped App token", () => {
  assert.match(workflow, /\npermissions:\n  contents: read\n\n/);
  assert.match(workflow, /uses: actions\/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510/);
  assert.match(workflow, /actions\/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0/);
  assert.match(workflow, /permissions: '{"contents":"read","pull_requests":"write","issues":"read"}'/);
  assert.match(workflow, /github-token: \$\{\{ steps\.app-token\.outputs\.token \}\}/);
  assert.match(workflow, /bot-login: \$\{\{ steps\.app-token\.outputs\.app-slug \}\}\[bot\]/);
  assert.match(workflow, /skipped fork PR, secrets are unavailable/);
  assert.equal([...workflow.matchAll(/if: steps\.ready\.outputs\.enabled == 'true'/g)].length, 7);
});

const replyJob = workflow.slice(workflow.indexOf("\n  reply:\n"));

test("the reply job runs only on comment events with the writer check left to the code, never on bot comments", () => {
  assert.ok(workflow.includes("\n  reply:\n"), "a reply job exists");
  assert.match(replyJob, /github\.event_name == 'pull_request_review_comment'/);
  assert.match(replyJob, /github\.event_name == 'issue_comment' && github\.event\.issue\.pull_request/);
  assert.match(replyJob, /github\.event\.comment\.user\.type != 'Bot'/);
  assert.match(replyJob, /!endsWith\(github\.event\.comment\.user\.login, '\[bot\]'\)/);
  assert.doesNotMatch(replyJob, /author_association/, "the code asks GitHub for permission, a webhook shows private members as CONTRIBUTOR");
  assert.match(replyJob, /timeout-minutes: 5/);
  assert.match(replyJob, /permissions:\n      contents: read\n/);
  assert.match(replyJob, /persist-credentials: false/);
  assert.match(replyJob, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.repository\.default_branch \}\}/);
  assert.match(replyJob, /permissions: '{"contents":"read","pull_requests":"write","issues":"read"}'/);
  assert.match(replyJob, /uses: bts-io\/codehawk\/actions\/pr-review@[0-9a-f]{40} # bot code/);
  assert.doesNotMatch(replyJob, /pull_request_target|secrets: inherit|github\.head_ref|\bref: \$\{\{ github\.event\.pull_request\.head/);
});

test("the review job still runs only on pull request events", () => {
  assert.match(reviewJob, /github\.event_name == 'pull_request' && \(inputs\.review_drafts \|\| !github\.event\.pull_request\.draft\)/);
});

test("related repositories use a separate owner-scoped contents-read token only when trusted base config enables them", () => {
  assert.match(reviewJob, /Check for related repository context[\s\S]*CODEHAWK_CONFIG: \$\{\{ inputs\.config_path \}\}/);
  assert.match(reviewJob, /steps\.related-context\.outputs\.enabled == 'true'[\s\S]*id: related-token/);
  assert.match(reviewJob, /id: related-token[\s\S]*owner: \$\{\{ github\.repository_owner \}\}[\s\S]*permission-contents: read/);
  assert.match(reviewJob, /appendFileSync\(process\.env\.GITHUB_OUTPUT, `names=\$\{[^`]*\}\\n`\)/);
  assert.match(reviewJob, /id: related-token[\s\S]*repositories: \$\{\{ steps\.related-context\.outputs\.names \}\}\n[\s\S]*permission-contents: read/);
  assert.match(reviewJob, /related-github-token: \$\{\{ steps\.related-token\.outputs\.token \|\| steps\.related-hosted\.outputs\.token \}\}/);
  const relatedStep = reviewJob.slice(reviewJob.indexOf("id: related-token"), reviewJob.indexOf("- name: Review added lines"));
  assert.doesNotMatch(relatedStep, /permission-(?:pull-requests|issues):/);
  assert.match(action, /related-github-token:[\s\S]*required: false/);
  assert.match(action, /CODEHAWK_RELATED_TOKEN: \$\{\{ inputs\.related-github-token \}\}/);
});

test("related repository names are filtered to valid same-owner entries and a failed mint never stops the review", () => {
  const configStep = reviewJob.slice(reviewJob.indexOf("- name: Check for related repository context"), reviewJob.indexOf("- name: Request related repository token"));
  const mintStep = reviewJob.slice(reviewJob.indexOf("- name: Mint related repository token"), reviewJob.indexOf("- name: Review added lines"));
  assert.match(configStep, /CODEHAWK_OWNER: \$\{\{ github\.repository_owner \}\}/);
  assert.doesNotMatch(runBlock(configStep), /\$\{\{/);
  assert.match(configStep, /process\.env\.CODEHAWK_OWNER/);
  assert.match(configStep, /toLowerCase\(\)/);
  assert.match(configStep, /`enabled=\$\{names\.length > 0\}\\n`/);
  assert.doesNotMatch(configStep, /enabled=\$\{Array\.isArray\(related\)/);
  assert.match(mintStep, /if: steps\.ready\.outputs\.enabled == 'true' && steps\.related-context\.outputs\.enabled == 'true' && steps\.app-token\.outputs\.source == 'app-key'\n/);
  assert.match(mintStep, /\n        continue-on-error: true\n/);
  assert.match(mintStep, /\n          owner: \$\{\{ github\.repository_owner \}\}\n          repositories: \$\{\{ steps\.related-context\.outputs\.names \}\}\n          permission-contents: read\n/);
  assert.doesNotMatch(mintStep, /permission-(?:pull-requests|issues|actions|workflows):/);

  const script = configStep.slice(configStep.indexOf("<<'NODE'\n") + 9, configStep.indexOf("\n          NODE"));
  const outputs = (owner: string, related: string[]) => {
    const lines: string[] = [];
    const fn = new Function("process", "appendFileSync", "existsSync", "readFileSync",
      script.replace(/^\s*import [^\n]*\n/gm, ""));
    fn({ env: { CODEHAWK_CONFIG: "config.json", CODEHAWK_OWNER: owner, GITHUB_OUTPUT: "out" } },
      (_path: string, line: string) => lines.push(line), () => true, () => JSON.stringify({ pr_review: { related_repositories: related } }));
    return Object.fromEntries(lines.join("").trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
  };
  assert.deepEqual(outputs("Example", ["example/consumer", "Other/thing", "bad", "example/", "a/b/c", "EXAMPLE/api"]),
    { enabled: "true", names: "consumer,api" });
  assert.deepEqual(outputs("example", ["other/consumer", "elsewhere/api"]), { enabled: "false", names: "" });
  assert.deepEqual(outputs("example", []), { enabled: "false", names: "" });
});

function runBlock(step: string) {
  return step.slice(step.indexOf("run: |"));
}

test("drafts are reviewed only when the caller asks for it", () => {
  assert.match(workflow, /      review_drafts:\n        description: [^\n]+\n        type: boolean\n        required: false\n        default: false\n/);
});
