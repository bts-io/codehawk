import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const at = (path: string) => new URL(`../${path}`, import.meta.url);
const read = (path: string) => { try { return readFileSync(at(path), "utf8"); } catch { return ""; } };

const RELATED_ACTION = `name: Code Hawk related token
description: Asks the token Worker for a contents read token on related repositories that allow this repository in their own .github/codehawk.json.
inputs:
  repositories:
    description: Comma-separated repository names under this repository's owner, at most three.
    required: true
  audience:
    description: OIDC audience required for a custom token Worker.
    required: false
  worker-url:
    description: The token Worker base URL.
    required: false
    default: https://token.codehawk.app
outputs:
  token:
    description: The contents read token for the allowed repositories, masked. Empty when none is allowed.
    value: \${{ steps.worker.outputs.token }}
  allowed:
    description: Comma-separated full names the token covers.
    value: \${{ steps.worker.outputs.allowed }}
  refused:
    description: Comma-separated full names the Worker refused.
    value: \${{ steps.worker.outputs.refused }}
runs:
  using: composite
  steps:
    - name: Set up Node
      uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7
      with:
        node-version: 24
    - name: Request the related token
      id: worker
      shell: bash
      env:
        CODEHAWK_TOKEN_MODE: related
        CODEHAWK_RELATED_REPOSITORIES: \${{ inputs.repositories }}
        CODEHAWK_OIDC_AUDIENCE: \${{ inputs.audience }}
        CODEHAWK_WORKER_URL: \${{ inputs.worker-url }}
      run: node "$GITHUB_ACTION_PATH/../../packages/action/dist/token.mjs"
`;

const workflow = read(".github/workflows/pr-review.yml");
const reviewJob = workflow.slice(workflow.indexOf("\n  review:\n"), workflow.indexOf("\n  reply:\n"));
const steps = reviewJob.split(/\n(?=      - )/).slice(1).map((step) => `${step.trim()}\n`);
const step = (name: string) => steps.find((s) => s.startsWith(`- name: ${name}\n`));

test("actions/related-token is exactly the related composite and reuses the token bundle", () => {
  assert.equal(read("actions/related-token/action.yml"), RELATED_ACTION);
  const entry = read("packages/action/src/entries/token.ts");
  assert.match(entry, /CODEHAWK_TOKEN_MODE/);
  assert.match(entry, /runRelatedToken/);
  assert.match(entry, /runToken/);
  assert.match(read("packages/action/dist/token.mjs"), /v1\/token\/related/, "the committed bundle carries the related form");
});

test("the hosted path requests related context from the Worker and the notice step is gone", () => {
  assert.equal(step("Note the hosted related repository limit"), undefined);
  assert.doesNotMatch(workflow, /related_repositories needs your own App key/);
  const hosted = step("Request related repository token");
  assert.ok(hosted, "hosted related step");
  const pin = /uses: bts-io\/codehawk\/actions\/pr-review@([0-9a-f]{40}) # bot code\n/.exec(reviewJob)?.[1];
  assert.ok(pin, "pr-review pin");
  assert.equal(hosted, [
    "- name: Request related repository token",
    "        if: steps.ready.outputs.enabled == 'true' && steps.related-context.outputs.enabled == 'true' && steps.app-token.outputs.source == 'worker'",
    "        id: related-hosted",
    "        continue-on-error: true",
    `        uses: bts-io/codehawk/actions/related-token@${pin} # bot code`,
    "        with:",
    "          repositories: ${{ steps.related-context.outputs.names }}",
    "          worker-url: ${{ inputs.token_worker_url }}",
    "          audience: ${{ inputs.token_worker_audience }}",
    "",
  ].join("\n"));
  const names = steps.map((s) => s.slice(8, s.indexOf("\n")));
  const check = names.indexOf("Check for related repository context");
  const at = names.indexOf("Request related repository token");
  const mint = names.indexOf("Mint related repository token");
  const token = steps.findIndex((s) => /actions\/token@/.test(s));
  assert.ok(token >= 0 && token < check && check + 1 === at && at + 1 === mint, names.join(" | "));
  assert.ok(reviewJob.includes("          related-github-token: ${{ steps.related-token.outputs.token || steps.related-hosted.outputs.token }}\n"));
  assert.equal([...workflow.matchAll(/related-hosted/g)].length, 2, "the hosted step id is used only by the review input");
});

test("the hosted related step carries no key, no permission slice and no direct mint", () => {
  const hosted = step("Request related repository token") ?? "";
  assert.doesNotMatch(hosted, /PRIVATE_KEY|private-key|app-id|permission|create-github-app-token|owner:/);
  const mint = step("Mint related repository token") ?? "";
  assert.match(mint, /steps\.app-token\.outputs\.source == 'app-key'\n/, "the App key path is unchanged");
});

test("the docs explain consent, what the caller gets and why", () => {
  const worker = read("docs/token-worker.md");
  assert.match(worker, /## Related repository tokens/);
  const section = worker.slice(worker.indexOf("## Related repository tokens"));
  for (const phrase of ["POST /v1/token/related", '"related_context"', '"allow"', "owner/*", "contents: read", "at most three",
    "other_owner", "same_repository", "not_installed", "no_consent_file", "invalid_consent_file", "not_allowed", "too_many_repositories",
    "default branch", "actions/related-token", "private_to_public"]) assert.ok(section.includes(phrase), phrase);
  assert.match(worker, /\| `too_many_repositories` \| 400 \| Request related context for at most 3 repositories\. \|/);
  assert.match(section, /once across both/, "single use across both routes is stated");

  const reviews = read("docs/reviews-and-replies.md");
  assert.match(reviews, /related_repositories[\s\S]*own App key/);
  assert.match(reviews, /related_context/);
  assert.match(reviews, /"allow": \[/);
  assert.doesNotMatch(reviews, /hosted CodeHawk App reads only this repository/);

  const config = read("docs/configuration.md");
  assert.match(config, /## Related context consent/);
  assert.match(config, /\| `allow` \| [^\n]*\| `\[\]` \| None \|/);

  const trust = read("docs/trust-model.md");
  assert.match(trust, /related_context\.allow/);

  for (const [path, text] of [["docs/token-worker.md", worker], ["docs/reviews-and-replies.md", reviews], ["docs/configuration.md", config], ["docs/trust-model.md", trust]] as const) {
    assert.doesNotMatch(text, /[–—]/, `${path} has no en or em dash`);
  }
});
