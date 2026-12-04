import { test } from "vitest";
import assert from "node:assert/strict";
import * as flowsSpec from "./flows-spec.ts";
import {
  actionProblems, diffSummary, driverPrompt, filesFromGitDiff, FlowsError, parseFlowsFile, planProblems, totp, trimSnapshot,
} from "./flows-spec.ts";

const user = { email: "owner@e2e.test", password: "pw", totp_secret: "secret" };
const file = (over = {}) => JSON.stringify({
  users: { owner: user },
  flows: [{ name: "Overview", user: "owner", start: "/app", steps: ["Check Overview shows"] }],
  ...over,
});

test("a flows file gives its users, flows and sign-in labels with defaults filled in", () => {
  const lib = parseFlowsFile(file({ sign_in: { code_label: "Code" } }));
  assert.equal(lib.flows.length, 1);
  assert.equal(lib.signIn.code_label, "Code");
  assert.equal(lib.signIn.email_label, "Email");
});

test("a flows file with an unknown user, an outside start or no steps is refused by name", () => {
  assert.throws(() => parseFlowsFile("{"), FlowsError);
  assert.throws(() => parseFlowsFile(file({ flows: [{ name: "x", user: "ghost", start: "/app", steps: ["a"] }] })), /ghost/);
  assert.throws(() => parseFlowsFile(file({ flows: [{ name: "x", user: "owner", start: "https://evil.example", steps: ["a"] }] })), /start/);
  assert.throws(() => parseFlowsFile(file({ flows: [{ name: "x", user: "owner", start: "/app", steps: [] }] })), /steps/);
  assert.throws(() => parseFlowsFile(file({ users: { owner: { email: "a" } } })), /totp_secret/);
});

const configuredValue = "configuredsecretvalue";
const namedSecretCases = [
  ["test user", "a test user name contains a configured secret value", {
    users: { [`owner-${configuredValue}`]: user },
    flows: [{ name: "Overview", user: `owner-${configuredValue}`, start: "/app", steps: ["Check Overview shows"] }],
  }],
  ["setup step", "a setup step name contains a configured secret value", {
    setups: { [`prepare-${configuredValue}`]: { script: "e2e:prepare", about: "Prepare the fixture" } },
    flows: [{ name: "Overview", user: "owner", start: "/app", steps: ["Check Overview shows"], setup: [`prepare-${configuredValue}`] }],
  }],
  ["setup parameter", "a setup parameter name contains a configured secret value", {
    setups: { prepare: { script: "e2e:prepare", about: "Prepare the fixture", params: { [`user_${configuredValue}`]: ["owner"] } } },
    flows: [{ name: "Overview", user: "owner", start: "/app", steps: ["Check Overview shows"],
      setup: [{ step: "prepare", with: { [`user_${configuredValue}`]: "owner" } }] }],
  }],
];

for (const [kind, message, fields] of namedSecretCases) test(`startup refuses a configured value in a ${kind} name before a gateway call`, () => {
  const library = parseFlowsFile(file(fields));
  let gatewayCalls = 0;
  assert.throws(() => {
    flowsSpec.assertNoConfiguredSecretNames(library, [configuredValue]);
    gatewayCalls++;
  }, (error) => {
    assert.equal((error as Error).message, message);
    assert.equal((error as Error).message.includes(configuredValue), false);
    return true;
  });
  assert.equal(gatewayCalls, 0);
});

test("totp matches the RFC 6238 SHA-1 vectors, from a text or a base32 secret", () => {
  const secret = "12345678901234567890";
  assert.equal(totp(secret, { now: 59_000 }), "287082");
  assert.equal(totp(secret, { now: 1111111109_000 }), "081804");
  assert.equal(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", { encoding: "base32", now: 59_000 }), "287082");
});

test("an action names its step and carries what its kind needs", () => {
  assert.deepEqual(actionProblems({ step: 1, action: "click", role: "link", name: "Insights" }, 2), []);
  assert.deepEqual(actionProblems({ step: 2, action: "done" }, 2), []);
  assert.match(actionProblems({ step: 3, action: "done" }, 2).join(), /step/);
  assert.match(actionProblems({ step: 1, action: "goto", url: "https://elsewhere.example" }, 2).join(), /goto/);
  assert.match(actionProblems({ step: 1, action: "fill", label: "Email" }, 2).join(), /value/);
  assert.match(actionProblems({ step: 1, action: "wait", ms: 60_000 }, 2).join(), /wait/);
  assert.match(actionProblems({ step: 1, action: "fail" }, 2).join(), /reason/);
  assert.match(actionProblems({ step: 1, action: "hover" }, 2).join(), /action must be/);
  assert.match(actionProblems([], 2).join(), /one JSON object/);
});

test("the driver prompt numbers the steps, keeps the latest history and cuts a long snapshot", () => {
  const flow = { name: "F", user: "owner", steps: ["one", "two"] };
  const history = Array.from({ length: 20 }, (_, i) => ({ step: 1, summary: `act ${i}`, outcome: "ok" }));
  const prompt = driverPrompt({ flow, history, url: "http://x/app", title: "Overview", snapshot: "x".repeat(20_000) });
  assert.match(prompt, /1\. one\n2\. two/);
  assert.doesNotMatch(prompt, /act 7 /);
  assert.match(prompt, /act 19/);
  assert.match(prompt, /snapshot cut at 15000/);
  assert.equal(trimSnapshot("short"), "short");
});

test("the diff summary names every file and stays inside its budget", () => {
  const files = Array.from({ length: 40 }, (_, i) => ({ filename: `f${i}.ts`, status: "modified", additions: 1, deletions: 0, patch: "+".repeat(3000) }));
  const text = diffSummary(files, 10_000);
  assert.ok(text.length <= 10_000);
  assert.match(text, /f39\.ts/);
  assert.match(text, /patch cut/);
});

test("git diff output splits into files with their patches", () => {
  const diff = `diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/b.ts b/b.ts\nnew file mode 100644\n--- /dev/null\n+++ b/b.ts\n@@ -0,0 +1 @@\n+hi\n`;
  const files = filesFromGitDiff(diff);
  assert.deepEqual(files.map((f) => [f.filename, f.status]), [["a.ts", "modified"], ["b.ts", "added"]]);
  assert.match(files[0]!.patch, /^@@/);
});

test("a plan needs three to five flows with known users", () => {
  const users = { owner: user };
  const flow = { name: "x", user: "owner", start: "/app", steps: ["a"] };
  assert.deepEqual(planProblems({ flows: [flow, flow, flow] }, users), []);
  assert.match(planProblems({ flows: [flow] }, users).join(), /3 to 5/);
  assert.match(planProblems({ flows: [flow, flow, { ...flow, user: "nobody" }] }, users).join(), /nobody/);
  assert.match(planProblems({}, users).join(), /flows/);
});
