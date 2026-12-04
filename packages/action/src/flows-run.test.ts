import type { Locator } from "./browser-types.ts";
import type { CompleteOptions } from "./gateway.ts";
import { test } from "vitest";
import assert from "node:assert/strict";
import { createSpend, SpendCapError, GatewayError } from "./gateway.ts";
import { configuredSecrets, createConfiguredSecretRedactor } from "./flows-diagnosis.ts";
import { MAX_ACTION_ERRORS, planFlows, runFlow, signIn } from "./flows-run.ts";
import { upsertComment } from "./flows.ts";
import { planPrompt, PLAN_SYSTEM, totp } from "./flows-spec.ts";

/** A page that records what it is asked and fails on locators named in `missing`. */
function fakePage({ missing = [] as string[], start = "http://app.test/app", snapshot = "- heading \"Overview\"" } = {}) {
  const log: string[][] = [];
  let url = start;
  const locator = (kind: string, key: string) => {
    const gone = missing.includes(key) || missing.includes(`${kind}:${key}`);
    const self: Locator = {
      first: () => self,
      or: (other: Locator) => (gone ? other : self),
      click: async () => { if (missing.includes(key)) throw new Error(`locator ${key} not found\nmore`); log.push(["click", kind, key]); },
      fill: async (value: string) => { if (missing.includes(key)) throw new Error(`no ${key}`); log.push(["fill", kind, key, value]); },
      waitFor: async () => { if (gone) throw new Error(`${key} not visible`); log.push(["see", key]); },
      ariaSnapshot: async () => snapshot,
      innerText: async () => "Overview\n  Just arrived\n4 · 1%",
    };
    return self;
  };
  return {
    log,
    url: () => url,
    title: async () => "Overview",
    locator: () => locator("css", "body"),
    getByRole: (role: string, { name }: { name: string }) => locator(role, name),
    getByLabel: (label: string) => locator("label", label),
    getByText: (text: string) => locator("text", text),
    keyboard: { press: async (key: string) => log.push(["press", key]) },
    goto: async (to: string) => { url = to; log.push(["goto", to]); },
    waitForTimeout: async () => {},
    waitForLoadState: async () => {},
    waitForURL: async (match: (arg0: URL) => unknown) => { url = "http://app.test/app"; assert.ok(match(new URL(url))); },
    route: async () => {},
    unroute: async () => {},
  };
}

/** A gateway that answers each call with the next scripted action, or throws when given an error. */
function fakeGateway(answers: unknown[]) {
  const prompts: string[] = [];
  return {
    prompts,
    completeJson: async ({ prompt, validate }: CompleteOptions) => {
      prompts.push(prompt!);
      const next = answers.shift();
      if (next instanceof Error) throw next;
      assert.deepEqual(validate!(next), [], JSON.stringify(next));
      return { value: next };
    },
  };
}

const flow = { name: "Insights", user: "owner", start: "/app", steps: ["Open Insights", "Check Churn shows"] };

test("a flow the model finishes passes, after each action is carried out on the page", async () => {
  const page = fakePage();
  const gateway = fakeGateway([
    { step: 1, action: "click", role: "link", name: "Insights" },
    { step: 2, action: "assert_visible", text: "Churn" },
    { step: 2, action: "assert_visible", role: "textbox", name: "Campaign name" },
    { step: 2, action: "done" },
  ]);
  const result = await runFlow({ page, flow, gateway, baseUrl: "http://app.test" });
  assert.equal(result.status, "passed");
  assert.deepEqual(page.log, [["click", "link", "Insights"], ["see", "Churn"], ["see", "Campaign name"]]);
  assert.match(gateway.prompts[3]!, /step 2: check "Churn" shows -> shows\n- step 2: check textbox "Campaign name" shows -> shows/);
});

test("a fail names its step, the step's text and the page it was on", async () => {
  const result = await runFlow({ page: fakePage(), flow, gateway: fakeGateway([{ step: 2, action: "fail", reason: "the chart shows an error" }]), baseUrl: "http://app.test" });
  assert.deepEqual([result.status, result.step, result.stepText, result.url, result.reason], ["failed", 2, "Check Churn shows", "http://app.test/app", "the chart shows an error"]);
});

test("a failed action goes back to the model, and too many in a row leave the flow blocked", async () => {
  const page = fakePage({ missing: ["Nope"] });
  const recovered = await runFlow({ page, flow, gateway: fakeGateway([
    { step: 1, action: "click", role: "link", name: "Nope" },
    { step: 1, action: "goto", url: "/app/insights" },
    { step: 2, action: "done" },
  ]), baseUrl: "http://app.test" });
  assert.equal(recovered.status, "passed");
  assert.match(recovered.history[0]!.outcome, /^error: locator Nope not found$/);
  assert.deepEqual(page.log.at(-1), ["goto", "http://app.test/app/insights"]);

  const stuck = await runFlow({ page: fakePage({ missing: ["Nope"] }), flow, baseUrl: "http://app.test",
    gateway: fakeGateway(Array.from({ length: MAX_ACTION_ERRORS }, () => ({ step: 1, action: "click", role: "link", name: "Nope" }))) });
  assert.equal(stuck.status, "blocked");
  assert.match(stuck.reason!, /5 actions in a row failed/);
});

test("the action cap, the spend cap and a gateway error each leave the flow blocked", async () => {
  const capped = await runFlow({ page: fakePage(), flow, baseUrl: "http://app.test", maxActions: 2,
    gateway: fakeGateway([{ step: 1, action: "wait", ms: 10 }, { step: 1, action: "wait", ms: 10 }]) });
  assert.deepEqual([capped.status, capped.reason], ["blocked", "no result within 2 actions"]);
  const spent = await runFlow({ page: fakePage(), flow, baseUrl: "http://app.test", gateway: fakeGateway([new SpendCapError("cap")]) });
  assert.deepEqual([spent.status, spent.reason], ["blocked", "the spend cap was reached"]);
  const down = await runFlow({ page: fakePage(), flow, baseUrl: "http://app.test", gateway: fakeGateway([new GatewayError("m answered 500")]) });
  assert.match(down.reason!, /could not be asked: m answered 500/);
});

test("repeated checks that do not show become an application failure while worker errors stay blocked", async () => {
  const missingWorker = {
    readPage: async () => ({ url: "http://app.test/app/customers", title: "Customers", snapshot: "- heading \"Customers\"" }),
    perform: async () => "does not show",
  };
  const checks = Array.from({ length: 2 }, () => ({ step: 2, action: "assert_visible", text: "All your customers" }));
  const missing = await runFlow({ worker: missingWorker, flow, gateway: fakeGateway(checks), baseUrl: "http://app.test", maxActions: 2 });
  assert.equal(missing.status, "failed");
  assert.match(missing.reason!, /All your customers.*does not show/i);

  const brokenWorker = {
    ...missingWorker,
    perform: async () => { throw new Error("browser worker operation failed"); },
  };
  const broken = await runFlow({ worker: brokenWorker, flow, gateway: fakeGateway(Array.from({ length: MAX_ACTION_ERRORS },
    () => ({ step: 2, action: "assert_visible", text: "All your customers" }))), baseUrl: "http://app.test" });
  assert.equal(broken.status, "blocked");
  assert.match(broken.reason!, /browser worker operation failed/);
});

test("a text check also finds a field by its label", async () => {
  const page = fakePage({ missing: ["text:Campaign name"] });
  const result = await runFlow({ page, flow, baseUrl: "http://app.test",
    gateway: fakeGateway([{ step: 2, action: "assert_visible", text: "Campaign name" }, { step: 2, action: "done" }]) });
  assert.equal(result.history[0]!.outcome, "shows");
});

test("a check whose text spans several elements passes on the page's visible text, and reports when it is not there", async () => {
  const page = fakePage({ missing: ["Just arrived 4 · 1%", "Gone"] });
  const result = await runFlow({ page, flow, baseUrl: "http://app.test", gateway: fakeGateway([
    { step: 2, action: "assert_visible", text: "just arrived 4 · 1%" },
    { step: 2, action: "assert_visible", text: "Gone" },
    { step: 2, action: "done" },
  ]) });
  assert.deepEqual(result.history.map((h) => h.outcome), ["shows", "does not show", "done"]);
});

test("done fails after an unrecovered failed check", async () => {
  const result = await runFlow({ page: fakePage({ missing: ["Gone"] }), flow, baseUrl: "http://app.test", gateway: fakeGateway([
    { step: 2, action: "assert_visible", text: "Gone" },
    { step: 2, action: "done" },
  ]) });

  assert.equal(result.status, "failed");
  assert.equal(result.step, 2);
  assert.match(result.reason!, /Gone.*does not show/i);
});

test("done passes when the same step shows after an earlier failed check", async () => {
  const result = await runFlow({ page: fakePage({ missing: ["Gone"] }), flow, baseUrl: "http://app.test", gateway: fakeGateway([
    { step: 2, action: "assert_visible", text: "Gone" },
    { step: 2, action: "assert_visible", text: "Churn" },
    { step: 2, action: "done" },
  ]) });

  assert.equal(result.status, "passed");
  assert.deepEqual(result.history.map((entry) => entry.outcome), ["does not show", "shows", "done"]);
});

test("goto refuses to leave the app", async () => {
  const page = fakePage();
  const result = await runFlow({ page, flow, baseUrl: "http://app.test", maxActions: 1,
    gateway: fakeGateway([{ step: 1, action: "goto", url: "/\\evil.example" }]) });
  assert.match(result.history[0]!.outcome, /stay on the app|error/);
  assert.equal(page.log.length, 0);
});

test("sign-in fills the password and the code worked out locally, with no model call", async () => {
  const page = fakePage({ start: "about:blank" });
  const signInConfig = { path: "/sign-in", email_label: "Email", password_label: "Password", submit: "Sign in", code_label: "Six-digit code", signed_in_path: "/app" };
  await signIn(page, signInConfig, { email: "o@e2e.test", password: "pw", totp_secret: "s" }, { now: () => 59_000 });
  assert.deepEqual(page.log.filter((l) => l[0] === "fill"), [
    ["fill", "label", "Email", "o@e2e.test"], ["fill", "label", "Password", "pw"], ["fill", "label", "Six-digit code", totp("s", { now: 59_000 })],
  ]);
});

test("planning picks flows for the change, and falls back to the library when it cannot", async () => {
  const library = { about: "", users: { owner: {} }, flows: [flow] };
  const picked = [flow, { ...flow, name: "B" }, { ...flow, name: "C", why: "touches churn" }];
  const files = [{ filename: "a.ts", patch: "+x" }];
  const ok = await planFlows({ gateway: fakeGateway([{ flows: picked }]), library, files });
  assert.deepEqual([ok.planned, ok.flows.length], [true, 3]);
  const failed = await planFlows({ gateway: fakeGateway([new GatewayError("twice bad")]), library, files });
  assert.deepEqual([failed.planned, failed.flows], [false, [flow]]);
  assert.match(failed.note, /twice bad/);
  const empty = await planFlows({ gateway: fakeGateway([]), library, files: [] });
  assert.equal(empty.planned, false);
  const spend = createSpend(0.01);
  assert.equal(spend.cap, 0.01);
});

test("planning keeps selected library flows unchanged and adds rewrites under distinct names", async () => {
  const customers = { name: "Open Customers", user: "owner", start: "/app", steps: ["Open Customers", "Check All your customers shows"] };
  const overview = { name: "Open Overview", user: "owner", start: "/app", steps: ["Check Overview shows"] };
  const library = { about: "Customer reporting", users: { owner: {} }, setups: {}, flows: [customers, overview] };
  const rewritten = { ...customers, start: "/app/customers", steps: ["Open Customers", "Check Customer segmentation shows"] };
  const added = { name: "Customer segment detail", user: "owner", start: "/app/customers", steps: ["Open a segment", "Check the segment detail shows"] };
  const result = await planFlows({ gateway: fakeGateway([{ flows: [rewritten, overview, added] }]), library,
    files: [{ filename: "src/customers.ts", patch: "+segmentation" }] });

  assert.deepEqual(result.flows.slice(0, 2), [customers, overview]);
  assert.deepEqual(result.flows.find((planned: { name: string; }) => planned.name === "Open Customers"), customers);
  const plannedRewrite = result.flows.find((planned: { steps: string|string[]; }) => planned.steps.includes("Check Customer segmentation shows"));
  assert.ok(plannedRewrite);
  assert.notEqual(plannedRewrite.name, customers.name);
  assert.ok(result.flows.some((planned: { name: string; }) => planned.name === `${added.name} (planned)`));
});

test("planning tags a near-name flow so it cannot stand in for a library flow", async () => {
  const customers = { name: "Open Customers", user: "owner", start: "/app", steps: ["Open Customers", "Check All your customers shows"] };
  const overview = { name: "Open Overview", user: "owner", start: "/app", steps: ["Open Overview", "Check Overview shows"] };
  const insights = { name: "Open Insights", user: "owner", start: "/app", steps: ["Open Insights", "Check Insights shows"] };
  const nearName = { name: "Open Customers page", user: "owner", start: "/app", steps: ["Open Customers", "Check Customers shows"] };
  const library = { about: "Customer reporting", users: { owner: {} }, setups: {}, flows: [customers, overview, insights] };
  const result = await planFlows({ gateway: fakeGateway([{ flows: [nearName, overview, insights] }]), library,
    files: [{ filename: "src/customers.ts", patch: "+customers" }] });

  assert.equal(result.flows.find((planned: { steps: string|string[]; }) => planned.steps.includes("Check Customers shows"))?.name, "Open Customers page (planned)");
  assert.equal(result.flows.some((planned: { name: string; }) => planned.name === nearName.name), false);
});

test("the planner is told that library flows are an unchanged baseline", () => {
  const library = { about: "Customer reporting", users: { owner: {} }, setups: {}, flows: [flow] };
  assert.match(PLAN_SYSTEM, /never (?:replace|rewrite|drop).*library flow/i);
  assert.match(planPrompt({ library, diff: "modified src/customers.ts" }), /exactly as written/i);
});

for (const [kind, change] of [
  ["start path", (planned: typeof flow) => ({ ...planned, start: "/app/[REDACTED]" })],
  ["step", (planned: typeof flow) => ({ ...planned, steps: ["Check [REDACTED] shows"] })],
] as const) test(`planning discards a redacted ${kind} before it can run`, async () => {
  const library = { about: "", users: { owner: {} }, setups: {}, flows: [flow] };
  const picked = [change(flow), { ...flow, name: "B" }, { ...flow, name: "C" }];
  const gateway = fakeGateway([{ flows: picked }]);
  const logs: string[] = [];
  const result = await planFlows({ gateway, library, files: [{ filename: "a.ts", patch: "+x" }],
    log: (line) => logs.push(line) });

  assert.strictEqual(result.flows, library.flows);
  assert.deepEqual(result, {
    flows: library.flows,
    planned: false,
    note: "Planning returned a redacted value, so the library flows ran.",
  });
  assert.deepEqual(logs, ["flows: planning returned a redacted value, running the library"]);
  assert.doesNotMatch(JSON.stringify(result.flows), /\[REDACTED\]/);
  assert.equal(gateway.prompts.length, 1);
});

test("configured values are redacted before planner prompt cuts and fallback logging", async () => {
  const markers = {
    step: "PLANSTEP7eb09f-private-value",
    patch: "PLANPATCH42da6c-private-value",
    error: "PLANERROR193c0d-private-value",
  };
  const secrets = configuredSecrets({
    env: { PATH: "/bin", PLAN_STEP: markers.step, PLAN_PATCH: markers.patch, PLAN_ERROR: markers.error },
    applicationNames: ["PLAN_STEP", "PLAN_PATCH", "PLAN_ERROR"],
  });
  const redact = createConfiguredSecretRedactor(secrets);
  const longStep = `${"s".repeat(2000)}${markers.step}`;
  const library = { about: "", users: { owner: {} }, setups: {}, flows: [{ ...flow, steps: [longStep, flow.steps[1]!] }] };
  const picked = [flow, { ...flow, name: "B" }, { ...flow, name: "C" }];
  const patch = `${"p".repeat(1490)}${markers.patch}`;
  const gateway = fakeGateway([{ flows: picked }]);
  const planned = await planFlows({ gateway, library, files: [{ filename: "a.ts", patch }], redact });
  assert.match(gateway.prompts[0]!, /\[REDACTED\]/);

  const logs: string[] = [];
  const boundaryError = new GatewayError(`${"e".repeat(190)}${markers.error}`);
  const fallback = await planFlows({ gateway: fakeGateway([boundaryError]), library, files: [{ filename: "a.ts", patch: "+x" }], redact,
    log: (line) => logs.push(line) });
  const outputs = [gateway.prompts.join("\n"), logs.join("\n"), JSON.stringify({ note: planned.note, fallbackNote: fallback.note })];
  const prefixes: Record<string, string> = { step: markers.step.slice(0, 12), patch: markers.patch.slice(0, 10), error: markers.error.slice(0, 10) };
  for (const output of outputs) {
    for (const [source, marker] of Object.entries(markers)) {
      assert.equal(output.includes(marker), false, `${source} full marker`);
      assert.equal(output.includes(prefixes[source]!), false, `${source} cut prefix`);
    }
  }
});

test("configured values are redacted before driver prompt cuts, history, stopped text and logging", async () => {
  const markers = {
    step: "DRVSTEPa184d2-private-value",
    url: "DRVURLf210c8-private-value",
    snapshot: "DRVSNAP5cbb0e-private-value",
    actionError: "DRVACT76ac81-private-value",
    stopped: "DRVSTOPec9264-private-value",
  };
  const names = Object.keys(markers).map((source) => `DRIVER_${source.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`);
  const env = { PATH: "/bin", ...Object.fromEntries(names.map((name, index) => [name, Object.values(markers)[index]])) };
  const secrets = configuredSecrets({ env, applicationNames: names });
  const redact = createConfiguredSecretRedactor(secrets);
  const sensitiveFlow = { ...flow, steps: [`${"w".repeat(2000)}${markers.step}`, flow.steps[1]!] };
  const page = fakePage({
    missing: [markers.actionError],
    start: `http://app.test/app?token=${markers.url}`,
    snapshot: `${"n".repeat(14_990)}${markers.snapshot}`,
  });
  const gateway = fakeGateway([
    { step: 1, action: "click", role: "button", name: markers.actionError },
    { step: 2, action: "fail", reason: markers.stopped },
  ]);
  const logs: string[] = [];
  const result = await runFlow({ page, flow: sensitiveFlow, gateway, baseUrl: "http://app.test", redact,
    log: (line) => logs.push(line) });
  const outputs = [gateway.prompts.join("\n"), logs.join("\n"), JSON.stringify(result)];
  const prefixes: Record<string, string> = {
    step: markers.step.slice(0, 12),
    url: markers.url.slice(0, 10),
    snapshot: markers.snapshot.slice(0, 10),
    actionError: markers.actionError.slice(0, 10),
    stopped: markers.stopped.slice(0, 10),
  };
  for (const output of outputs) {
    assert.match(output, /\[REDACTED\]/);
    for (const [source, marker] of Object.entries(markers)) {
      assert.equal(output.includes(marker), false, `${source} full marker`);
      assert.equal(output.includes(prefixes[source]!), false, `${source} cut prefix`);
    }
  }
});

test("the comment replaces the bot's earlier one, and is posted once when there is none", async () => {
  const calls = [] as unknown[];
  const github = (existing: { id: number; user: { login: string; }; body: string; }[]) => ({
    request: async (method: string, path: string, body: unknown) => (calls.push([method, path, body]), { data: method === "GET" ? existing : {} }),
    comment: async (n: number, body: string) => (calls.push(["POST", n, body]), { id: 9 }),
  });
  const mine = { id: 5, user: { login: "codehawk-app[bot]" }, body: "<!-- codehawk:test-run -->\nold" };
  const theirs = { id: 6, user: { login: "someone" }, body: "<!-- codehawk:test-run --> copied" };
  assert.deepEqual(await upsertComment(github([theirs, mine]) as unknown as Parameters<typeof upsertComment>[0], "o/r", 3, "codehawk-app[bot]", "new @x"), { id: 5, updated: true });
  assert.deepEqual(calls.at(-1), ["PATCH", "/repos/o/r/issues/comments/5", { body: "new @​x" }]);
  assert.deepEqual(await upsertComment(github([theirs]) as unknown as Parameters<typeof upsertComment>[0], "o/r", 3, "codehawk-app[bot]", "first"), { id: 9, updated: false });
  assert.deepEqual(calls.at(-1), ["POST", 3, "first"]);
});
