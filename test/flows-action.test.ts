import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const guide = readFileSync(new URL("../docs/browser-flows.md", import.meta.url), "utf8");
const action = readFileSync(new URL("../actions/flows/action.yml", import.meta.url), "utf8");

test("setup steps are off unless the caller switches them on, and only named variables reach the container", () => {
  assert.match(action, /\n  allow-setup:\n    description: [^\n]+\n    required: false\n    default: "false"\n/);
  assert.match(action, /\n  setup-env:\n    description: [^\n]+\n    required: false\n    default: ""\n/);
  assert.match(action, /FLOWS_ALLOW_SETUP: \$\{\{ inputs\.allow-setup \}\}/);
  assert.match(action, /FLOWS_SETUP_ENV: \$\{\{ inputs\.setup-env \}\}/);
  assert.match(action, /run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/packages\/action\/dist\/flows\.mjs"/);
  assert.match(action, /PLAYWRIGHT_IMAGE: \$\{\{ inputs\.playwright-image \}\}/);
  assert.doesNotMatch(action, /names=\(|docker run|pass\+=/);
});

test("the documented flows example checks out without persisted credentials before the action", () => {
  const example = readFileSync(new URL("../.github/workflows/browser-flows.yml", import.meta.url), "utf8");
  const checkout = example!.indexOf("uses: actions/checkout@");
  assert.ok(checkout >= 0, "the example has a checkout step");
  const checkoutStep = example!.slice(checkout, example!.indexOf("\n      - uses:", checkout));
  assert.match(checkoutStep, /^uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n/);
  assert.match(checkoutStep, /\n\s+persist-credentials: false(?:\n|$)/);
  assert.ok(checkout < example!.indexOf("uses: bts-io/codehawk/actions/flows@"));
});

test("runtime diagnosis keeps caller ownership, one spend cap, and private expiring artifacts documented", () => {
  for (const phrase of ["flows_diagnosis", "stdout and stderr", "seeded", "does not provision a hosted sandbox", "private", "30 days", "seven days"]) {
    assert.ok(guide.includes(phrase), `missing ${phrase}`);
  }
  assert.match(guide, /`caps\.flows`[^.]*planner[^.]*driver[^.]*diagnosis/i);
  assert.match(guide, /Spend is uncapped unless a cap is set/);
  assert.match(guide, /logs[^.]*redact|redact[^.]*logs/i);
  assert.match(guide, /missing|not provided/i);
  assert.doesNotMatch(action, /hosted sandbox/i);
});
