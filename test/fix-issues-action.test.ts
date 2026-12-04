import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const action = readFileSync(new URL("../actions/fix-issues/action.yml", import.meta.url), "utf8");
const steps = action.split(/\n    - /).slice(1);

test("the fix-issues action has a fix stage and a publish stage, and only the fix stage gets inference credentials", () => {
  assert.match(action, /\n  stage:\n/);
  const fix = steps.find((s) => /packages\/action\/dist\/fix-issues\.mjs" fix/.test(s));
  const publish = steps.find((s) => /packages\/action\/dist\/fix-issues\.mjs" publish/.test(s));
  assert.ok(fix && publish);
  assert.match(fix, /if: inputs\.stage == 'fix'/);
  assert.match(publish, /if: inputs\.stage == 'publish'/);
  for (let n = 1; n <= 8; n++) {
    assert.ok(fix.includes(`CODEHAWK_CREDENTIAL_${n}: \${{ inputs.credential-${n} }}`));
  }
  assert.doesNotMatch(publish, /gateway|INFERENCE|CREDENTIAL_|TEST_IMAGE/i);
  assert.doesNotMatch(fix, /GITHUB_TOKEN: \$\{\{ inputs\.app-token/);
});

test("the record moves between stages as a short-lived artifact through pinned actions, and no run step interpolates", () => {
  assert.match(action, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d/);
  assert.match(action, /uses: actions\/download-artifact@[0-9a-f]{40} # v\d/);
  assert.match(action, /retention-days: 1/);
  for (const [, block] of action.matchAll(/run: ([^\n]*(?:\n {8}[^\n]*)*)/g)) assert.doesNotMatch(block!, /\$\{\{/);
  for (const [, ref] of action.matchAll(/uses: [\w.-]+\/[\w./-]+@(\S+)/g)) assert.match(ref!, /^[0-9a-f]{40}$/);
});
