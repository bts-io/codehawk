import type { BrowserPage, Locator } from "./browser-types.ts";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOne } from "./flows.ts";
import { configuredSecrets, createConfiguredSecretRedactor } from "./flows-diagnosis.ts";
import { planFlows } from "./flows-run.ts";
import { parseFlowsFile } from "./flows-spec.ts";

const library = parseFlowsFile(JSON.stringify({
  users: { leaver: { email: "leaver@e2e.test", password: "pw", totp_secret: "secret" } },
  setups: { "remove-member": { script: "e2e:setup:remove-member", about: "Removes a member", params: { user: ["leaver"] } } },
  flows: [{ name: "Open Overview after losing a membership", user: "leaver", start: "/app", steps: ["Check the app says you are no longer a member"],
    setup: [{ step: "remove-member", with: { user: "leaver" } }] }],
}));
const flow = library.flows[0]!;

/** A browser whose one page records sign-in, navigation and model turns into `order`. */
function fakeBrowser(order: string[], fills: string[][] = []) {
  let url = "about:blank";
  const locator = (key: string) => {
    const self = {
      first: () => self,
      fill: async (value: string) => { fills.push([key, value]); order.push(`fill ${key}`); },
      click: async () => order.push(`click ${key}`),
      waitFor: async () => {},
      ariaSnapshot: async () => "- heading \"Overview\"",
      innerText: async () => "",
    };
    return self as Locator;
  };
  const page: BrowserPage = {
    url: () => url,
    title: async () => "Example",
    route: async () => {},
    unroute: async () => {},
    goto: async (to: string|{ toString: () => string; }) => { url = new URL(to, "http://app.test").href; order.push(`goto ${new URL(url).pathname}`); },
    getByLabel: (label: string) => locator(label),
    getByRole: (role: string, { name }: { name: string }) => locator(`${role}:${name}`),
    getByText: (text: string) => locator(text),
    locator: () => locator("body"),
    waitForURL: async () => { url = "http://app.test/app"; order.push("signed in"); },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    keyboard: { press: async () => {} },
    screenshot: async () => {},
    video: () => null,
  };
  return { newContext: async () => ({ newPage: async () => page, close: async () => order.push("closed") }) };
}

const gatewayFor = (order: string[]) => ({ completeJson: async () => { order.push("model"); return { value: { step: 1, action: "done" } }; } });

test("a flow's setup steps run after sign-in and before its start page opens or the model is asked", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "flows-one-"));
  onTestFinished(() => rm(outDir, { recursive: true, force: true }));
  const order: string[] = [];
  const setup = async (f: import("./flows-spec.ts").Flow) => { order.push(`setup ${f.setup!.map((s) => s.step).join(",")}`); return { ok: true, reason: "" }; };
  const result = await runOne({ browser: fakeBrowser(order), flow, library, gateway: gatewayFor(order),
    baseUrl: "http://app.test", outDir, log: () => {}, setup });
  assert.equal(result.status, "passed");
  assert.deepEqual(result.setup, flow!.setup);
  const at = (entry: string) => order.indexOf(entry);
  assert.ok(at("signed in") >= 0 && at("signed in") < at("setup remove-member"), order.join(" | "));
  assert.ok(at("setup remove-member") < at("goto /app"), order.join(" | "));
  assert.ok(at("goto /app") < at("model"), order.join(" | "));
});

test("a failed setup leaves the flow could-not-complete with its reason, without opening the start page or asking the model", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "flows-one-"));
  onTestFinished(() => rm(outDir, { recursive: true, force: true }));
  const order: string[] = [];
  const setup = async () => ({ ok: false, reason: 'setup step "remove-member" failed (exit 1)' });
  const result = await runOne({ browser: fakeBrowser(order), flow, library, gateway: gatewayFor(order),
    baseUrl: "http://app.test", outDir, log: () => {}, setup });
  assert.deepEqual([result.status, result.step, result.reason], ["blocked", null, 'setup step "remove-member" failed (exit 1)']);
  assert.ok(!order.includes("goto /app"), order.join(" | "));
  assert.ok(!order.includes("model"), order.join(" | "));
  assert.ok(order.includes("closed"));
});

test("a flow without setup steps never calls the setup runner", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "flows-one-"));
  onTestFinished(() => rm(outDir, { recursive: true, force: true }));
  const order: never[] = [];
  let called = false;
  const result = await runOne({ browser: fakeBrowser(order), flow: { ...flow, setup: [] }, library, gateway: gatewayFor(order),
    baseUrl: "http://app.test", outDir, log: () => {}, setup: async () => { called = true; return { ok: true, reason: "" }; } });
  assert.equal(result.status, "passed");
  assert.equal(called, false);
});

test("raw configured flow values still drive sign-in, setup and navigation while result fields are redacted", async () => {
  const configuredValue = "raw-flow-config-value-61d3b8";
  const sensitiveLibrary = parseFlowsFile(JSON.stringify({
    users: {
      [configuredValue]: { email: "raw-user@example.test", password: configuredValue, totp_secret: "raw-user-totp" },
    },
    setups: {
      "select-user": { script: "e2e:setup:select-user", about: "Selects a seeded user", params: { user: [configuredValue] } },
    },
    flows: [{
      name: `Open ${configuredValue}`,
      user: configuredValue,
      start: `/app/${configuredValue}`,
      steps: ["Check the raw flow opens"],
      setup: [{ step: "select-user", with: { user: configuredValue } }],
      why: `Covers ${configuredValue}`,
    }],
  }));
  const secrets = configuredSecrets({
    env: { PATH: "/bin", APP_PRIVATE_VALUE: configuredValue },
    applicationNames: ["APP_PRIVATE_VALUE"],
    library: sensitiveLibrary,
  });
  const redact = createConfiguredSecretRedactor(secrets);
  const planned = await planFlows({ gateway: {} as import("./gateway.ts").GatewayClient, library: sensitiveLibrary, files: [], redact });
  const outDir = await mkdtemp(join(tmpdir(), "flows-one-"));
  onTestFinished(() => rm(outDir, { recursive: true, force: true }));
  const order: string|string[] = [];
  const fills: string[][] = [];
  let setupValue = "";
  const result = await runOne({
    browser: fakeBrowser(order, fills),
    flow: planned.flows[0]!,
    library: sensitiveLibrary,
    gateway: gatewayFor(order),
    baseUrl: "http://app.test",
    outDir,
    log: () => {},
    redact,
    setup: async (rawFlow: import("./flows-spec.ts").Flow) => { setupValue! = rawFlow.setup![0]!.with.user!; return { ok: true, reason: "" }; },
  });
  assert.equal(fills.some(([, value]) => value === configuredValue), true);
  assert.equal(setupValue, configuredValue);
  assert.equal(order.includes(`goto /app/${configuredValue}`), true);
  assert.equal(JSON.stringify(result).includes(configuredValue), false);
  assert.match(JSON.stringify(result), /\[REDACTED\]/);
});
