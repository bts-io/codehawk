// Contract tests for issue #15: workflows and actions pass the standard provider secrets.
import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const SECRETS = { CODEHAWK_OPENAI_API_KEY: "openai-api-key", CODEHAWK_ANTHROPIC_API_KEY: "anthropic-api-key", CODEHAWK_GOOGLE_API_KEY: "google-api-key", CODEHAWK_GATEWAY_TOKEN: "gateway-token" };

function block(text: string, name: string, indent: number) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `${" ".repeat(indent)}${name}:`);
  assert.ok(start >= 0, `Missing ${name}`);
  let end = start + 1;
  while (end < lines.length && (!lines[end]!.trim() || lines[end]!.search(/\S/) > indent)) end++;
  return lines.slice(start, end).join("\n");
}

for (const name of ["pr-review", "weekly-review", "fix-request"]) test(`${name} workflow takes the standard key secrets`, () => {
  const text = read(`.github/workflows/${name}.yml`);
  for (const [secret, input] of Object.entries(SECRETS)) {
    assert.match(block(text, secret, 6), /required: false/);
    assert.ok(text.includes(`${input}: \${{ secrets.${secret} }}`), `${name} forwards ${secret}`);
  }
  assert.doesNotMatch(text, /secrets: inherit|pull_request_target/);
});

test("PR review and reply readiness need only the App, not the inference document", () => {
  const text = read(".github/workflows/pr-review.yml");
  assert.doesNotMatch(text, /\[ -z "\$INFERENCE" \]/);
  assert.match(text, /\[ -z "\$\{ACTIONS_ID_TOKEN_REQUEST_URL:-\}" \] && \[ "\$HAS_APP_KEY" != true \]/);
  assert.doesNotMatch(text, /^\s+APP_ID:|^\s+APP_KEY: \$\{\{ secrets\./m);
});

for (const name of ["pr-review", "weekly-review", "fix-issues", "fix-request", "flows"]) test(`${name} action maps the standard key inputs to their environment names`, () => {
  const text = read(`actions/${name}/action.yml`);
  for (const [secret, input] of Object.entries(SECRETS)) {
    assert.match(block(text, input, 2), /required: false/);
    assert.ok(text.includes(`${secret}: \${{ inputs.${input} }}`), `${name} maps ${input}`);
  }
});

test("docs describe the settings file and the secret names", () => {
  const configuration = read("docs/configuration.md");
  assert.match(configuration, /## Models and spend caps/);
  for (const secret of Object.keys(SECRETS)) assert.ok(configuration.includes(secret), `configuration.md names ${secret}`);
  assert.match(read("docs/getting-started.md"), /"provider": "openai", "model": "your-model-id"/);
});

test("fix request carries validated settings from resolve into its isolated fix job", () => {
  const workflow = read(".github/workflows/fix-request.yml");
  const action = read("actions/fix-request/action.yml");
  assert.ok(workflow.includes("settings: ${{ needs.resolve.outputs.settings }}"));
  assert.ok(action.includes("CODEHAWK_SETTINGS: ${{ inputs.settings }}"));
  assert.match(block(action.slice(action.indexOf("outputs:")), "settings", 2), /resolve\.outputs\.settings|steps\.resolve\.outputs\.settings/);
});

// Metadata remains visible to an installation token without contents permission.
function privateRepository(contentsRead: boolean) {
  return { async request(_method: string, path: string) {
    if (path === "/repos/example/private") return { status: 200, data: { default_branch: "main" } };
    if (!contentsRead) throw Object.assign(new Error("Not Found"), { status: 404 });
    if (path === "/repos/example/private/contents/.github/codehawk.json?ref=main") {
      return { status: 200, data: { content: Buffer.from(JSON.stringify({ provider: "openai", model: "test-model" })).toString("base64") } };
    }
    throw new Error(`Unexpected request ${path}`);
  } };
}

test("a private repository token without contents read cannot report missing settings", async () => {
  const { resolveSetup } = await import("../packages/action/src/settings.ts");
  await assert.rejects(resolveSetup({ github: privateRepository(false), repo: "example/private", path: ".github/codehawk.json", env: {} }),
    (error: unknown) => (error as { status?: number }).status === 404);
});

for (const [file, job, token] of [
  ["weekly-review", "review", "bot"],
  ["pr-review", "review", "app-token"],
  ["pr-review", "reply", "app-token"],
  ["fix-request", "resolve", null],
] as const) test(`${file} ${job} settings token loads private repository settings`, async () => {
  const { resolveSetup } = await import("../packages/action/src/settings.ts");
  const text = block(read(`.github/workflows/${file}.yml`), job, 2);
  let contentsRead: boolean;
  if (token) {
    const step = text.split(/(?=      - name:)/).find((step) => step.includes(`id: ${token}\n`));
    assert.ok(step, `Missing ${token}`);
    assert.ok(text.includes(`github-token: \${{ steps.${token}.outputs.token`));
    const permissions = step!.match(/permissions: '([^']+)'/)?.[1];
    contentsRead = permissions ? JSON.parse(permissions).contents === "read" : /permission-contents: read/.test(step);
  } else {
    assert.ok(text.includes("github-token: \${{ github.token }}"));
    contentsRead = /contents: read/.test(block(text, "permissions", 4));
  }
  const setup = await resolveSetup({ github: privateRepository(contentsRead), repo: "example/private", path: ".github/codehawk.json", env: {} });
  assert.equal(setup.settings.provider, "openai");
  assert.equal(setup.settings.model, "test-model");
});

test("inline related context reads the configured file when present", () => {
  const text = read(".github/workflows/pr-review.yml");
  const script = text.split("node --input-type=module <<'NODE'\n")[1]!.split('          NODE')[0]!.replace(/^\s*import .*;$/gm, '');
  const run = new Function('process', 'console', 'appendFileSync', 'existsSync', 'readFileSync', script);
  for (const currentExists of [false, true]) {
    const output: string[] = [];
    const reads: string[] = [];
    run({ env: { CODEHAWK_CONFIG: '.github/codehawk.json', CODEHAWK_OWNER: 'team', GITHUB_OUTPUT: 'output' } },
      {}, (_path: string, line: string) => output.push(line),
      () => currentExists,
      (path: string) => { reads.push(path); return JSON.stringify({ pr_review: { related_repositories: ['team/related'] } }); });
    assert.deepEqual(reads, currentExists ? ['.github/codehawk.json'] : []);
    assert.ok(output.includes(currentExists ? 'names=related\n' : 'names=\n'));
  }
});
