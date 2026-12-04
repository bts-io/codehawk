import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const slots = Array.from({ length: 8 }, (_, i) => i + 1);

function inputBlock(text: string, name: string, indent: number) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `${" ".repeat(indent)}${name}:`);
  assert.ok(start >= 0, `Missing input ${name}`);
  let end = start + 1;
  while (end < lines.length && (!lines[end]!.trim() || lines[end]!.search(/\S/) > indent)) end++;
  return lines.slice(start, end).join("\n");
}

for (const name of ["pr-review", "weekly-review"]) test(`${name} reusable workflow accepts explicit optional credential slots`, () => {
  const text = read(`.github/workflows/${name}.yml`);
  for (const n of slots) {
    assert.match(inputBlock(text, `CODEHAWK_CREDENTIAL_${n}`, 6), /required: false/);
    assert.ok(text.includes(`credential-${n}: \${{ secrets.CODEHAWK_CREDENTIAL_${n} }}`));
  }
  assert.doesNotMatch(text, /gateway_account_id:|gateway_id:|security_model:|bug_model:|confirm_fallback_model:|^      model:/m);
  assert.doesNotMatch(text, /secrets: inherit|pull_request_target/);
});

test("PR review and reply readiness no longer require any Cloudflare credential", () => {
  const text = read(".github/workflows/pr-review.yml");
  assert.doesNotMatch(text, /GATEWAY_ACCOUNT|GATEWAY_ID/);
  assert.match(text, /skipped fork PR, secrets are unavailable/);
  assert.match(text, /ref: \$\{\{ github\.event\.pull_request\.base\.sha/);
  assert.match(text, /permissions: '{"contents":"read","pull_requests":"write","issues":"read"}'/);
});

for (const name of ["pr-review", "weekly-review", "fix-issues", "flows"]) test(`${name} action exposes all isolated secret slots`, () => {
  const text = read(`actions/${name}/action.yml`);
  for (const n of slots) {
    assert.match(inputBlock(text, `credential-${n}`, 2), /required: false/);
    assert.ok(text.includes(`CODEHAWK_CREDENTIAL_${n}: \${{ inputs.credential-${n} }}`));
  }
  assert.doesNotMatch(text, /^  (?:gateway-account-id|gateway-id|model|plan-model|security-model|bug-model|confirm-fallback-model):/m);
  const runLines = text.split("\n").filter((line) => /^\s+run:/.test(line));
  for (const line of runLines) assert.doesNotMatch(line, /\$\{\{/);
});

test("fix publish gets no inference document, credential slot or test-image", () => {
  const text = read("actions/fix-issues/action.yml");
  assert.match(inputBlock(text, "test-image", 2), /required: false/);
  assert.ok(text.includes("CODEHAWK_TEST_IMAGE: ${{ inputs.test-image }}"));
  const publish = text.slice(text.indexOf("- name: Open the pull requests"));
  assert.match(publish, /packages\/action\/dist\/fix-issues\.mjs" publish/);
  assert.doesNotMatch(publish, /CREDENTIAL_|TEST_IMAGE|credential-/);
});

test("flows launches a trusted host coordinator, not a credential-bearing browser container", () => {
  const text = read("actions/flows/action.yml");
  assert.match(text, /run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/packages\/action\/dist\/flows\.mjs"/);
  assert.doesNotMatch(text, /names=\(|docker run|pass\+=/);
  assert.match(text, /PLAYWRIGHT_IMAGE: \$\{\{ inputs\.playwright-image \}\}/);
});

test("flows requires a caller-owned application image and argv instead of an earlier runner app", () => {
  const text = read("actions/flows/action.yml");
  for (const name of ["application-image", "application-command"]) assert.match(inputBlock(text, name, 2), /required: false/);
  assert.match(inputBlock(text, "application-image", 2), /digest|sha256/i);
  assert.match(inputBlock(text, "application-command", 2), /JSON|argv/);
  assert.match(inputBlock(text, "application-env", 2), /required: false/);
  assert.ok(text.includes("CODEHAWK_APPLICATION_IMAGE: ${{ inputs.application-image }}"));
  assert.ok(text.includes("CODEHAWK_APPLICATION_COMMAND: ${{ inputs.application-command }}"));
  assert.ok(text.includes("FLOWS_APPLICATION_ENV: ${{ inputs.application-env }}"));
  assert.doesNotMatch(text, /against the app the job started|Where the job started the app/);
});

test("static scanning remains entirely independent of inference credentials", () => {
  const text = read(".github/workflows/pr-scan.yml");
  assert.doesNotMatch(text, /CODEHAWK_CREDENTIAL_|gateway-token:/);
  assert.match(text, /Scan without repository credentials/);
});

test("getting-started includes a direct-only installation without mandatory Cloudflare settings", () => {
  const text = read("docs/getting-started.md");
  assert.match(text, /CODEHAWK_OPENAI_API_KEY/);
  assert.doesNotMatch(text, /CODEHAWK_CREDENTIAL_1/);
  assert.doesNotMatch(text, /gateway_account_id:|gateway_id:|CODEHAWK_GATEWAY_TOKEN:/);
});

for (const file of ["README.md", "docs/overview.md", "docs/configuration.md", "docs/costs-and-caps.md", "docs/browser-flows.md", "docs/fix-issues.md"]) test(`${file} describes profiles or the new inference contract`, () => {
  const text = read(file);
  assert.match(text, /profile|inference|route|provider, model/i);
  assert.doesNotMatch(text, /Code Hawk sends model calls through Cloudflare AI Gateway|Every model call goes through the AI Gateway/);
});

test("flow and fix docs no longer accept model credential disclosure through proc", () => {
  for (const file of ["docs/browser-flows.md", "docs/fix-issues.md"]) {
    const text = read(file);
    assert.doesNotMatch(text, /can read[\s\S]{0,160}(?:gateway token|bot's own tokens)/);
    assert.match(text, /container|isolat/i);
  }
});

test("flow caller examples and migration forbid earlier repository host processes", () => {
  for (const file of ["docs/browser-flows.md"]) {
    const url = new URL(`../${file}`, import.meta.url);
    assert.ok(existsSync(url), `Missing ${file}`);
    const text = readFileSync(url, "utf8");
    for (const required of ["application-image", "application-command", "sha256:"]) assert.ok(text.includes(required), `${file} lacks ${required}`);
    assert.match(text, /private PID|PID namespace/i);
    assert.match(text, /(?:must not|never|do not|prohibit|forbid)[^.\n]{0,180}host|host[^.\n]{0,180}(?:prohibit|forbid)/i);
    assert.match(text, /earlier|already.running|left running/i);
    assert.doesNotMatch(text, /workflow starts its app on the runner/);
    for (const [, block] of text.matchAll(/```(?:ya?ml|sh|bash)\n([\s\S]*?)```/g)) {
      assert.doesNotMatch(block!, /^\s*(?:run:\s*|[>|]\s*)?(?:npm\s+(?:ci|install|start|run\s+(?:start|dev))|bun\s+(?:install|run\s+(?:start|dev)))\b/m,
        `${file} contains a host repository install/start command`);
    }
  }
});
