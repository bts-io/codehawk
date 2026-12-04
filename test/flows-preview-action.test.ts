import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const guide = readFileSync(new URL("../docs/preview-browser-flows.md", import.meta.url), "utf8");
const security = readFileSync(new URL("../docs/browser-flow-security.md", import.meta.url), "utf8");
const action = readFileSync(new URL("../actions/flows/action.yml", import.meta.url), "utf8");

const input = (name: string, required: boolean, defaultValue?: string) => new RegExp(
  `\\n  ${name}:\\n    description: [^\\n]+\\n    required: ${required}\\n${defaultValue === undefined ? "" : `    default: ${defaultValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`}`);

test("the flows action takes preview inputs and container settings are no longer required", () => {
  assert.match(action, input("target", false, '"container"'));
  assert.match(action, input("preview-environments", false, '""'));
  assert.match(action, input("preview-hosts", false, '""'));
  assert.match(action, input("preview-creators", false, '""'));
  assert.match(action, input("preview-label", false, "hawk-browser-flows"));
  assert.match(action, input("preview-bypass", false, '"none"'));
  assert.match(action, input("preview-bypass-secret", false));
  assert.match(action, input("preview-bypass-client-id", false));
  assert.match(action, input("preview-wait-seconds", false, '"600"'));
  assert.doesNotMatch(action, /github\.event\.deployment|FLOWS_DEPLOYMENT_ID/);
  assert.match(action, input("application-image", false));
  assert.match(action, input("application-command", false));
  for (const line of [
    "FLOWS_TARGET: ${{ inputs.target }}",
    "FLOWS_PREVIEW_ENVIRONMENTS: ${{ inputs.preview-environments }}",
    "FLOWS_PREVIEW_HOSTS: ${{ inputs.preview-hosts }}",
    "FLOWS_PREVIEW_CREATORS: ${{ inputs.preview-creators }}",
    "FLOWS_PREVIEW_LABEL: ${{ inputs.preview-label }}",
    "FLOWS_PREVIEW_BYPASS: ${{ inputs.preview-bypass }}",
    "CODEHAWK_PREVIEW_BYPASS_SECRET: ${{ inputs.preview-bypass-secret }}",
    "CODEHAWK_PREVIEW_BYPASS_CLIENT_ID: ${{ inputs.preview-bypass-client-id }}",
    "FLOWS_PREVIEW_WAIT_SECONDS: ${{ inputs.preview-wait-seconds }}",
    "PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}",
  ]) assert.ok(action.includes(line), `missing ${line}`);
});

test("the guide documents a preview caller triggered only by pull_request with no image or start command", () => {
  const section = guide.slice(guide.indexOf("## Preview deployments"));
  assert.ok(guide.includes("## Preview deployments"), "missing the preview section");
  const example = section.match(/```yaml\n([\s\S]*?)```/)![1]!;
  assert.doesNotMatch(example, /deployment_status/);
  assert.match(example, /\n  pull_request:\n    types: \[labeled, synchronize, reopened\]\n/);
  assert.match(example, /github\.event_name == 'pull_request'/);
  assert.match(example, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(example, /uses: bts-io\/codehawk\/\.github\/workflows\/preview-flows.yml@<sha>/);
  assert.match(example, /id-token: write/);
  assert.match(section, /`deployments: read`/);
  assert.match(section, /persist-credentials: false/);
  assert.doesNotMatch(example, /application-image|application-command/);
  for (const phrase of ["x-vercel-protection-bypass", "CF-Access-Client-Id", "CF-Access-Client-Secret", "Netlify", "environment_url", "preview-hosts", "forks", "not provided"]) {
    assert.ok(section.includes(phrase), `missing ${phrase}`);
  }
  assert.match(section, /Netlify[^.]*no documented bypass/i);
});

test("the security guide names the preview trust boundary", () => {
  for (const phrase of ["preview-hosts", "preview-creators", "bypass", "only to the preview origin", "forks"]) {
    assert.ok(security.includes(phrase), `missing ${phrase}`);
  }
});


test("the reusable preview workflow gates its secret-bearing job on a same-repository PR", () => {
  const workflow = readFileSync(new URL("../.github/workflows/preview-flows.yml", import.meta.url), "utf8");
  assert.match(workflow, /on:\n  workflow_call:/);
  assert.doesNotMatch(workflow, /deployment_status|pull_request_target|secrets: inherit/);
  const job = workflow.slice(workflow.indexOf("  flows:"));
  const gate = job.slice(0, job.indexOf("    steps:"));
  assert.match(gate, /github\.event_name == 'pull_request'/);
  assert.match(gate, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(job, /target: preview/);
});


test("the reusable preview workflow and docs caller use different concurrency groups", () => {
  const workflow = readFileSync(new URL("../.github/workflows/preview-flows.yml", import.meta.url), "utf8");
  const section = guide.slice(guide.indexOf("## Preview deployments"));
  const example = section.match(/```yaml\n([\s\S]*?)```/)![1]!;
  const group = (text: string) => text.match(/concurrency:\n  group: ([^\n]+)/)?.[1];
  assert.ok(group(workflow));
  assert.ok(group(example));
  assert.notEqual(group(workflow), group(example));
  assert.ok(group(workflow)!.endsWith("-preview-flows"));
});

test("preview tokens stay in trusted preparation and reporting jobs while browser execution gets none", () => {
  const workflow = readFileSync(new URL("../.github/workflows/preview-flows.yml", import.meta.url), "utf8");
  const jobs = Object.fromEntries([...workflow.matchAll(/^  (prepare|flows|report):\n([\s\S]*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gm)].map((match) => [match[1], match[2]!]));
  for (const name of ["prepare", "report"]) {
    const job = jobs[name]!;
    assert.match(job, /id-token: write/);
    assert.match(job, /actions\/token@[a-f0-9]{40}/);
    assert.match(job, /permissions: '{"contents":"read","pull_requests":"write","deployments":"read"}'/);
    assert.doesNotMatch(job, /actions\/checkout@|npm ci|docker run|pull_request\.head\.sha/);
  }
  assert.match(jobs.flows!, /stage: browser/);
  assert.match(jobs.flows!, /persist-credentials: false/);
  assert.doesNotMatch(jobs.flows!, /id-token: write|actions\/token@|github-token:|PRIVATE_KEY|outputs\.token/);
  assert.doesNotMatch(workflow, /create-github-app-token/);
  assert.doesNotMatch(workflow, /^ {6}inference:/m);
  for (const [key, input] of Object.entries({ OPENAI_API_KEY: "openai-api-key", ANTHROPIC_API_KEY: "anthropic-api-key", GOOGLE_API_KEY: "google-api-key", GATEWAY_TOKEN: "gateway-token" })) {
    assert.ok(jobs.flows!.includes(`${input}: \${{ secrets.CODEHAWK_${key} }}`));
  }
});
