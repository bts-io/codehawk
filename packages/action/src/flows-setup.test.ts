import { test } from "vitest";
import assert from "node:assert/strict";
import { flowsComment } from "./flows-comment.ts";
import { planFlows } from "./flows-run.ts";
import {
  describeSetup, MAX_SETUP_STEPS, normaliseSetup, parseFlowsFile, planProblems, planPrompt, PLAN_SYSTEM,
} from "./flows-spec.ts";
import { execCommand, orderFlows, runSetups, SETUP_TIMEOUT_MS, setupAllowed, setupArgs } from "./flows-setup.ts";

const user = { email: "owner@e2e.test", password: "pw", totp_secret: "secret" };
const leaver = { email: "leaver@e2e.test", password: "pw", totp_secret: "secret2" };
const setups = {
  "remove-member": { script: "e2e:setup:remove-member", about: "Removes a member from the test company", params: { user: ["leaver"] } },
  "close-company": { script: "e2e:setup:close-company", about: "Closes the test company" },
};
const overview = { name: "Overview", user: "owner", start: "/app", steps: ["Check Overview shows"] };
const file = (over = {}) => JSON.stringify({ users: { owner: user, leaver }, flows: [overview], setups, ...over });
const withSetup = (setup: unknown, extra = {}) => file({ flows: [{ ...overview, setup }], ...extra });

test("a flows file keeps its named setup steps and a flow's setup list in one shape", () => {
  const lib = parseFlowsFile(withSetup(["close-company", { step: "remove-member", with: { user: "leaver" } }]));
  assert.deepEqual(lib.setups, setups);
  assert.deepEqual(lib.flows[0]!.setup, [{ step: "close-company", with: {} }, { step: "remove-member", with: { user: "leaver" } }]);
  const plain = parseFlowsFile(JSON.stringify({ users: { owner: user }, flows: [overview] }));
  assert.deepEqual(plain.setups, {});
  assert.deepEqual(plain.flows[0]!.setup, []);
  assert.deepEqual(normaliseSetup(undefined), []);
  assert.equal(MAX_SETUP_STEPS, 3);
});

test("a setup step that is not in the list, or a parameter that was not declared or allowed, is refused by name", () => {
  assert.throws(() => parseFlowsFile(withSetup(["drop-tables"])), /drop-tables/);
  assert.throws(() => parseFlowsFile(withSetup(["remove-member"])), /remove-member.*user/);
  assert.throws(() => parseFlowsFile(withSetup([{ step: "close-company", with: { force: "yes" } }])), /force/);
  assert.throws(() => parseFlowsFile(withSetup([{ step: "remove-member", with: { user: "owner" } }])), /owner/);
  assert.throws(() => parseFlowsFile(withSetup(["close-company", "close-company", "close-company", "close-company"])), /at most 3/);
  assert.throws(() => parseFlowsFile(withSetup("close-company")), /setup/);
});

test("the setup list itself is checked: names, npm script names, an about line and parameter values", () => {
  const bad = (entry: unknown) => withSetup([], { setups: entry });
  assert.throws(() => parseFlowsFile(bad({ "Bad Name": { script: "e2e:x", about: "a" } })), /Bad Name/);
  assert.throws(() => parseFlowsFile(bad({ x: { script: "e2e; rm -rf /", about: "a" } })), /script/);
  assert.throws(() => parseFlowsFile(bad({ x: { script: "e2e:x" } })), /about/);
  assert.throws(() => parseFlowsFile(bad({ x: { script: "e2e:x", about: "a", params: { user: [] } } })), /user/);
  assert.throws(() => parseFlowsFile(bad({ x: { script: "e2e:x", about: "a", params: { user: ["le aver"] } } })), /le aver/);
  assert.throws(() => parseFlowsFile(bad([{ script: "e2e:x", about: "a" }])), /setups/);
});

const planned = (setup: unknown) => ({ flows: [overview, overview, { ...overview, setup }].map((f, i) => ({ ...f, name: `F${i}` })) });

test("the planner may name setup steps only from the list, with allowed values", () => {
  const users = { owner: user, leaver };
  assert.deepEqual(planProblems(planned([{ step: "remove-member", with: { user: "leaver" } }]), users, setups), []);
  assert.match(planProblems(planned(["wipe-database"]), users, setups).join(), /wipe-database/);
  assert.match(planProblems(planned([{ step: "remove-member", with: { user: "owner" } }]), users, setups).join(), /owner/);
  assert.match(planProblems(planned(["close-company"]), users, {}).join(), /close-company/);
});

test("the planner reads every setup step with its allowed values and is told to pick only from them", () => {
  const lib = parseFlowsFile(file());
  const prompt = planPrompt({ library: lib, diff: "Files changed (0):\n" });
  assert.match(prompt, /Setup steps/);
  assert.match(prompt, /- remove-member: Removes a member from the test company \(user: leaver\)/);
  assert.match(prompt, /- close-company: Closes the test company/);
  assert.doesNotMatch(planPrompt({ library: parseFlowsFile(JSON.stringify({ users: { owner: user }, flows: [overview] })), diff: "" }), /Setup steps/);
  assert.match(PLAN_SYSTEM, /"setup"/);
  assert.match(PLAN_SYSTEM, /only/);
});

test("planned flows come back with their setup in one shape, and the plan check knows the setup list", async () => {
  const lib = parseFlowsFile(file());
  let validate;
  const answer = planned("close-company".split(" "));
  const gateway = { completeJson: async (options: import("./gateway.ts").CompleteOptions) => { validate = options.validate; return { value: structuredClone(answer) }; } };
  const plan = await planFlows({ gateway, library: lib, files: [{ filename: "a.ts", patch: "+x" }] });
  assert.deepEqual(plan.flows[2]!.setup, [{ step: "close-company", with: {} }]);
  assert.deepEqual(plan.flows[0]!.setup, []);
  assert.deepEqual(validate!(answer), []);
  assert.match(validate!(planned(["ghost"])).join(), /ghost/);
});

test("a setup step runs as its npm script with each declared parameter as a flag, in name order", () => {
  assert.deepEqual(setupArgs(setups["close-company"], {}), ["run", "--silent", "e2e:setup:close-company"]);
  assert.deepEqual(setupArgs(setups["remove-member"], { user: "leaver" }), ["run", "--silent", "e2e:setup:remove-member", "--", "--user=leaver"]);
  assert.deepEqual(setupArgs({ script: "s", about: "a", params: { user: ["u"], company: ["c"] } }, { user: "u", company: "c" }),
    ["run", "--silent", "s", "--", "--company=c", "--user=u"]);
});

const scripts = { "e2e:setup:remove-member": "tsx remove.ts", "e2e:setup:close-company": "tsx close.ts" };
const env = {
  PATH: "/bin", HOME: "/tmp/home", CI: "true", DATABASE_URL: "postgres://example@localhost:5432/example",
  GITHUB_TOKEN: "ghs_secret", CODEHAWK_GATEWAY_TOKEN: "gw-secret", CODEHAWK_S3_SECRET_ACCESS_KEY: "s3-secret",
};
const ok = { code: 0, signal: null, timedOut: false, stdout: "", stderr: "" };

function fakeExec(answers: import("./child-sandbox.ts").ExecResult[] = []) {
  const calls: { file: string; args: string[]; options: import("./child-sandbox.ts").ExecOptions }[] = [];
  const exec = async (file: string, args: string[], options: import("./child-sandbox.ts").ExecOptions) => {
    calls.push({ file, args, options });
    return answers.shift() ?? ok;
  };
  return { calls, exec };
}

const steps = [{ step: "close-company", with: {} }, { step: "remove-member", with: { user: "leaver" } }];
const run = (over = {}) => runSetups({ steps, setups, scripts, env, names: ["DATABASE_URL"], allowed: true, cwd: "/work", log: () => {}, ...over });

test("setup steps run in order, in the checkout, with only the named variables and none of the bot's secrets", async () => {
  const { calls, exec } = fakeExec();
  assert.deepEqual(await run({ exec }), { ok: true, reason: "" });
  assert.deepEqual(calls.map((c) => [c.file, ...c.args]), [
    ["npm", "run", "--silent", "e2e:setup:close-company"],
    ["npm", "run", "--silent", "e2e:setup:remove-member", "--", "--user=leaver"],
  ]);
  for (const call of calls) {
    assert.deepEqual(call.options.env, { PATH: "/bin", HOME: "/tmp/home", CI: "true", DATABASE_URL: "postgres://example@localhost:5432/example" });
    assert.equal(call.options.cwd, "/work");
    assert.equal(call.options.timeoutMs, SETUP_TIMEOUT_MS);
  }
  assert.equal(SETUP_TIMEOUT_MS, 120_000);
});

test("a failed step stops the rest and names the step and exit code, never its output", async () => {
  const logged: string[] = [];
  const { calls, exec } = fakeExec([{ code: 1, signal: null, timedOut: false, stdout: "", stderr: "boom at row 3" }!]);
  const result = await run({ exec, log: (line: string) => logged.push(line) });
  assert.deepEqual(result, { ok: false, reason: 'setup step "close-company" failed (exit 1)' });
  assert.equal(calls.length, 1);
  assert.deepEqual(logged, ["flows: setup close-company: started", "flows: setup close-company: exited with status 1"]);
  assert.doesNotMatch(logged.join("\n"), /boom at row 3/);
});

test("setup stdout and stderr values never reach the coordinator logger", async () => {
  const printedValue = "configured-setup-value-39f601";
  const logged: string[] = [];
  const { exec } = fakeExec([{ code: 0, signal: null, timedOut: false, stdout: `${printedValue}\n`, stderr: `${printedValue}\n` }!]);
  const result = await run({ steps: [steps[0]], exec, log: (line: string) => logged.push(line) });
  assert.deepEqual(result, { ok: true, reason: "" });
  assert.deepEqual(logged, ["flows: setup close-company: started", "flows: setup close-company: exited with status 0"]);
  assert.doesNotMatch(logged.join("\n"), /configured-setup-value|39f601/);
});

test("a step past its time limit is reported as such", async () => {
  const { exec } = fakeExec([{ code: null, signal: "SIGKILL", timedOut: true, stdout: "", stderr: "" }!]);
  assert.deepEqual(await run({ exec }), { ok: false, reason: 'setup step "close-company" did not finish within 120 s' });
});

test("nothing runs when setup is not allowed, the npm script is missing, or a step or value is not on the list", async () => {
  for (const [over, pattern] of [
    [{ allowed: false }, /throwaway database/],
    [{ scripts: { "e2e:setup:close-company": "tsx close.ts" } }, /remove-member.*e2e:setup:remove-member.*package\.json/],
    [{ steps: [{ step: "ghost", with: {} }] }, /ghost/],
    [{ steps: [{ step: "remove-member", with: { user: "owner" } }] }, /owner/],
  ] as const) {
    const { calls, exec } = fakeExec();
    const result = await run({ exec, ...over });
    assert.equal(result.ok, false);
    assert.match(result.reason, pattern!);
    assert.equal(calls.length, 0, JSON.stringify(over));
  }
});

test("setup is allowed only by the action's switch or the local flag", () => {
  assert.equal(setupAllowed({}), false);
  assert.equal(setupAllowed({ FLOWS_ALLOW_SETUP: "yes" }), false);
  assert.equal(setupAllowed({ FLOWS_ALLOW_SETUP: "true" }), true);
  assert.equal(setupAllowed({}, true), true);
});

test("the real runner gives the exit code, and stops a command past its time limit", async () => {
  const exited = await execCommand(process.execPath, ["-e", "process.exit(3)"], { cwd: process.cwd(), env: { PATH: process.env.PATH }, timeoutMs: 10_000 });
  assert.deepEqual([exited.code, exited.timedOut], [3, false]);
  const seen = await execCommand(process.execPath, ["-e", "console.log(Object.keys(process.env).sort().join(','))"],
    { cwd: process.cwd(), env: { PATH: process.env.PATH, ONLY_THIS: "1" }, timeoutMs: 10_000 });
  assert.equal(seen.code, 0);
  assert.doesNotMatch(seen.stdout, /GITHUB_TOKEN|CODEHAWK_GATEWAY_TOKEN/);
  assert.match(seen.stdout, /ONLY_THIS/);
  const slow = await execCommand(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { cwd: process.cwd(), env: { PATH: process.env.PATH }, timeoutMs: 200 });
  assert.equal(slow.timedOut, true);
});

test("flows that change state run after the ones that do not, each group in its planned order", () => {
  const f = (name: string, setup: import("./flows-spec.ts").SetupStep[] = []) => ({ ...overview, name, setup });
  const ordered = orderFlows([f("a", steps), f("b"), f("c", steps), f("d")]);
  assert.deepEqual(ordered.map((x) => x.name), ["b", "d", "a", "c"]);
});

test("the comment names each flow's setup steps under its name", () => {
  assert.equal(describeSetup(steps), "close-company, remove-member (user leaver)");
  const body = flowsComment({
    results: [{ name: "Open Overview after losing a membership", user: "leaver", status: "passed", setup: [{ step: "remove-member", with: { user: "leaver" } }] }],
    spent: 0, cap: 1, sha: "abc", runUrl: "", expiresAt: null, planned: true,
  });
  assert.match(body, /\| Open Overview after losing a membership<br>Set up: remove-member \(user leaver\) \| leaver \| Pass \|/);
});
