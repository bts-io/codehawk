import type { BrowserPage } from "./browser-types.ts";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { startApplication } from "./child-sandbox.ts";
import { serveBrowserWorker } from "./flows-browser-worker.ts";
import {
  changedHunks, classifyFlowResult, configuredSecrets, createConfiguredSecretRedactor, diagnoseFlow, prepareFlowEvidence,
} from "./flows-diagnosis.ts";

const image = `example/app@sha256:${"a".repeat(64)}`;
const files = [{
  filename: "src/checkout-total.mjs",
  status: "modified",
  patch: [
    "@@ -1,3 +1,4 @@",
    " export function checkoutTotal(subtotal, discount) {",
    "-  return subtotal - discount;",
    "+  const total = subtotal + discount;",
    "+  return total;",
    " }",
  ].join("\n"),
}];

function child() {
  const process = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(signal?: string): boolean; pid?: number };
  process.stdin = new PassThrough();
  process.stdout = new PassThrough();
  process.stderr = new PassThrough();
  process.kill = () => true;
  return process;
}

const commandOk = () => ({ code: 0, signal: null, timedOut: false, stdout: "", stderr: "" });

test("the caller application can attach stdout and stderr from only the current flow interval", async () => {
  const process = child();
  const application = await startApplication({
    image,
    args: ["node", "server.mjs"],
    cwd: "/workspace/app",
    env: { PATH: "/bin" },
    spawn: () => process,
    exec: async () => commandOk(),
  });
  try {
    process.stdout.write("before the flow\n");
    const mark = application.markLogs();
    process.stdout.write("checkout request started\n");
    process.stderr.write("total assertion failed\n");
    assert.deepEqual(application.logsSince(mark), [
      { stream: "stdout", text: "checkout request started\n" },
      { stream: "stderr", text: "total assertion failed\n" },
    ]);
  } finally {
    await application.close();
  }
});

test("browser evidence keeps console errors and relevant same-origin document, fetch, and xhr failures", async () => {
  const cwd = await mkdtemp(join(process.cwd(), ".hawk-flow-evidence-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "flow");
  await mkdir(dir);

  const page = new EventEmitter() as EventEmitter & BrowserPage;
  page.video = () => null;
  page.screenshot = async ({ path }) => {
    page.emit("console", {
      type: () => "error",
      text: () => "TypeError: total is not finite",
      location: () => ({ url: "http://app.test/assets/checkout.js", lineNumber: 18, columnNumber: 7 }),
    });
    const failedRequest = {
      method: () => "GET",
      url: () => "http://app.test/api/checkout",
      resourceType: () => "fetch",
      failure: () => ({ errorText: "net::ERR_CONNECTION_RESET" }),
    };
    page.emit("requestfailed", failedRequest);
    page.emit("response", {
      status: () => 500,
      url: () => "http://app.test/api/total",
      request: () => ({ method: () => "POST", resourceType: () => "xhr" }),
    });
    page.emit("response", {
      status: () => 404,
      url: () => "https://cdn.example.test/missing.png",
      request: () => ({ method: () => "GET", resourceType: () => "image" }),
    });
    await writeFile(path, "screenshot");
  };
  const browser = {
    newContext: async () => ({ newPage: async () => page, close: async () => {} }),
    close: async () => {},
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let responseText = "";
  output.on("data", (chunk) => responseText += chunk.toString());
  const serving = serveBrowserWorker({ input, output, loadPlaywright: async () => ({ launch: async () => browser }) });
  input.end([
    { id: 1, method: "launch", params: {} },
    { id: 2, method: "startFlow", params: { baseUrl: "http://app.test", dir } },
    { id: 3, method: "finishFlow", params: {} },
    { id: 4, method: "close", params: {} },
  ].map((request) => JSON.stringify(request)).join("\n") + "\n");
  await serving;
  const finished = responseText.trim().split("\n").map(JSON.parse as (text: string) => {id: number; result: import("./browser-types.ts").BrowserRecording; error?: {message: string; code: string}}).find((reply) => reply.id === 3)!.result;
  assert.deepEqual(finished.consoleErrors, [{
    text: "TypeError: total is not finite",
    url: "http://app.test/assets/checkout.js",
    line: 19,
    column: 8,
  }]);
  assert.deepEqual(finished.networkFailures, [
    { kind: "request", method: "GET", url: "http://app.test/api/checkout", status: null, error: "net::ERR_CONNECTION_RESET" },
    { kind: "response", method: "POST", url: "http://app.test/api/total", status: 500, error: "" },
  ]);
});

test("browser evidence never keeps a configured value prefix cut at 2000 characters", async () => {
  const cwd = await mkdtemp(join(process.cwd(), ".hawk-flow-boundary-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "flow");
  await mkdir(dir);
  const configuredValue = `browser-boundary-value-2f815c-${"v".repeat(2100)}`;
  const page = new EventEmitter() as EventEmitter & BrowserPage;
  page.video = () => null;
  page.screenshot = async ({ path }) => {
    page.emit("console", {
      type: () => "error",
      text: () => configuredValue,
      location: () => ({ url: `http://app.test/error?detail=${configuredValue}`, lineNumber: 0, columnNumber: 0 }),
    });
    page.emit("requestfailed", {
      method: () => "GET",
      url: () => `http://app.test/api/failure?detail=${configuredValue}`,
      resourceType: () => "fetch",
      failure: () => ({ errorText: configuredValue }),
    });
    await writeFile(path, "screenshot");
  };
  const browser = {
    newContext: async () => ({ newPage: async () => page, close: async () => {} }),
    close: async () => {},
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let responseText = "";
  output.on("data", (chunk) => responseText += chunk.toString());
  const serving = serveBrowserWorker({ input, output, loadPlaywright: async () => ({ launch: async () => browser }) });
  input.end([
    { id: 1, method: "launch", params: {} },
    { id: 2, method: "startFlow", params: { baseUrl: "http://app.test", dir } },
    { id: 3, method: "finishFlow", params: {} },
    { id: 4, method: "close", params: {} },
  ].map((request) => JSON.stringify(request)).join("\n") + "\n");
  await serving;
  const browserEvidence = responseText.trim().split("\n").map(JSON.parse as (text: string) => {id: number; result: import("./browser-types.ts").BrowserRecording; error?: {message: string; code: string}}).find((reply) => reply.id === 3)!.result;
  const evidence = prepareFlowEvidence({ browser: browserEvidence, secrets: [configuredValue] });
  const reportText = JSON.stringify(evidence);
  assert.equal(reportText.includes(configuredValue), false);
  assert.equal(reportText.includes(configuredValue.slice(0, 100)), false);
});

test("a missing text check is a normal worker result while a closed page stays an operation error", async () => {
  const cwd = await mkdtemp(join(process.cwd(), ".hawk-flow-check-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "flow");
  await mkdir(dir);
  let pageClosed = false;
  const body = {
    ariaSnapshot: async () => "- heading \"Customers\"",
    innerText: async () => {
      if (pageClosed) throw new Error("Target page, context or browser has been closed");
      return "Customers";
    },
  };
  const missing = {
    first() { return this; },
    or() { return this; },
    waitFor: async () => { throw new Error("strict mode violation"); },
  };
  const closed = {
    ...missing,
    waitFor: async () => { throw new Error("Target page, context or browser has been closed"); },
  };
  const page = new EventEmitter() as EventEmitter & BrowserPage;
  page.url = () => "http://app.test/app/customers";
  page.title = async () => "Customers";
  page.locator = (() => body) as unknown as BrowserPage["locator"];
  page.getByText = ((text: string) => {
    pageClosed = text === "Closed page";
    return pageClosed ? closed : missing;
  }) as unknown as BrowserPage["getByText"];
  page.getByLabel! = ((text: string) => text === "Closed page" ? closed : missing) as unknown as BrowserPage["getByLabel"];
  const browser = {
    newContext: async () => ({ newPage: async () => page, close: async () => {} }),
    close: async () => {},
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let responseText = "";
  output.on("data", (chunk) => responseText += chunk.toString());
  const serving = serveBrowserWorker({ input, output, loadPlaywright: async () => ({ launch: async () => browser }) });
  input.end([
    { id: 1, method: "launch", params: {} },
    { id: 2, method: "startFlow", params: { baseUrl: "http://app.test", dir } },
    { id: 3, method: "perform", params: { action: { step: 1, action: "assert_visible", text: "All your customers" }, baseUrl: "http://app.test" } },
    { id: 4, method: "perform", params: { action: { step: 1, action: "assert_visible", text: "Closed page" }, baseUrl: "http://app.test" } },
    { id: 5, method: "close", params: {} },
  ].map((request) => JSON.stringify(request)).join("\n") + "\n");
  await serving;
  const replies = responseText.trim().split("\n").map(JSON.parse as (text: string) => {id: number; result: import("./browser-types.ts").BrowserRecording; error?: {message: string; code: string}});
  assert.deepEqual(replies.find((reply) => reply.id === 3), { id: 3, result: "does not show" });
  assert.equal(replies.find((reply) => reply.id === 4)!.error!.code, "BROWSER_ERROR");
});

test("the application base URL stays visible while a real secret in the same URL is redacted", () => {
  const baseUrl = "http://localhost:3000";
  const realSecret = "url-token-private-value";
  const secrets = configuredSecrets({
    env: {
      PATH: "/bin",
      APP_ORIGIN: baseUrl,
      APP_HOST: "localhost",
      APP_PORT: "3000",
      REAL_SECRET: realSecret,
    },
    applicationNames: ["APP_ORIGIN", "APP_HOST", "APP_PORT", "REAL_SECRET"],
    baseUrl,
  });
  const redact = createConfiguredSecretRedactor(secrets);
  assert.equal(redact(`${baseUrl}/app/customers?token=${realSecret}`), `${baseUrl}/app/customers?token=[REDACTED]`);
});

test("configured URLs with path or query values are redacted while bare origins stay visible", () => {
  const webhookUrl = "https://hooks.slack.com/services/T000/B000/configured-value";
  const queryKeyUrl = "https://api.example.com/v1?key=configured-value";
  const origin = "http://localhost:3000";
  const originWithSlash = "http://localhost:3000/";
  const secrets = configuredSecrets({
    env: { PATH: "/bin", WEBHOOK_URL: webhookUrl, QUERY_KEY_URL: queryKeyUrl, APP_ORIGIN: origin, APP_ORIGIN_SLASH: originWithSlash },
    applicationNames: ["WEBHOOK_URL", "QUERY_KEY_URL", "APP_ORIGIN", "APP_ORIGIN_SLASH"],
  });
  const redact = createConfiguredSecretRedactor(secrets);

  assert.equal(redact(webhookUrl), "[REDACTED]");
  assert.equal(redact(queryKeyUrl), "[REDACTED]");
  assert.equal(redact(origin), origin);
  assert.equal(redact(originWithSlash), originWithSlash);
});

test("short application values and bare origins stay visible while longer values and authenticated URLs are redacted", () => {
  const secrets = configuredSecrets({
    env: {
      PATH: "/bin",
      APP_NAME: "hawk",
      APP_REGION: "region-8",
      APP_ORIGIN: "https://minio.example.test:9000",
      PRIVATE_ORIGIN: "https://reader:password@example.test/storage",
      GITHUB_TOKEN: "gh1",
      CODEHAWK_CREDENTIAL_1: "mk2",
    },
    applicationNames: ["APP_NAME", "APP_REGION", "APP_ORIGIN", "PRIVATE_ORIGIN"],
    library: { users: { owner: { password: "pw3", totp_secret: "otp4" } } },
  });
  const redact = createConfiguredSecretRedactor(secrets);
  assert.equal(redact("apps/worker/hawk_worker/jobs.py"), "apps/worker/hawk_worker/jobs.py");
  assert.equal(redact("deploy region-8"), "deploy [REDACTED]");
  assert.equal(redact("https://minio.example.test:9000/storage/objects"), "https://minio.example.test:9000/storage/objects");
  assert.equal(redact("connect through https://reader:password@example.test/storage"), "connect through [REDACTED]");
  assert.equal(redact("gh1 mk2 pw3 otp4"), "[REDACTED] [REDACTED] [REDACTED] [REDACTED]");
});

test("text evidence is bounded and every configured secret form is redacted before diagnosis or reporting", () => {
  const rawSecret = "p@ss word/value";
  const secrets = configuredSecrets({
    env: {
      PATH: "/bin",
      DATABASE_URL: rawSecret,
      SETUP_KEY: "setup-private-value",
      GITHUB_TOKEN: "github-private-value",
      CODEHAWK_CREDENTIAL_1: "model-private-value",
      CODEHAWK_S3_SECRET_ACCESS_KEY: "storage-private-value",
    },
    applicationNames: ["DATABASE_URL"],
    setupNames: ["SETUP_KEY"],
    library: { users: { owner: { email: "owner@example.test", password: "fixture-password", totp_secret: "fixture-totp" } } },
  });
  const consoleErrors = Array.from({ length: 30 }, (_, index) => ({
    text: `${index} ${rawSecret} ${encodeURIComponent(rawSecret)} ${"x".repeat(1500)}`,
    url: "http://app.test/app",
    line: index + 1,
    column: 1,
  }));
  const networkFailures = Array.from({ length: 30 }, (_, index) => ({
    kind: "response",
    method: "GET",
    url: `http://app.test/api/${index}?token=github-private-value`,
    status: 500,
    error: "model-private-value",
  }));
  const applicationLogs = Array.from({ length: 300 }, (_, index) => ({
    stream: index % 2 ? "stderr" : "stdout",
    text: `${index} fixture-password fixture-totp setup-private-value storage-private-value ${"z".repeat(100)}`,
  }));
  const evidence = prepareFlowEvidence({
    history: [{ step: 1, summary: `fill ${rawSecret}`, outcome: "error: github-private-value" }],
    browser: { consoleErrors, networkFailures },
    applicationLogs,
    secrets,
  });
  const text = JSON.stringify(evidence);
  for (const secret of [rawSecret, encodeURIComponent(rawSecret), "setup-private-value", "github-private-value", "model-private-value",
    "storage-private-value", "fixture-password", "fixture-totp"]) assert.ok(!text.includes(secret), secret);
  assert.match(text, /\[REDACTED\]/);
  assert.ok(evidence.consoleErrors.length <= 20);
  assert.ok(evidence.networkFailures.length <= 20);
  assert.ok(evidence.applicationLogs.length <= 200);
  assert.ok(JSON.stringify(evidence.applicationLogs).length <= 12_000);
  assert.ok(evidence.consoleErrors.every((entry) => entry.text.length <= 1000));
});

test("classification separates application failures from environment blockers", () => {
  assert.equal(classifyFlowResult({ status: "passed", reason: "" }), "passed");
  assert.equal(classifyFlowResult({ status: "failed", reason: "the total is wrong" }), "application_failure");
  for (const reason of [
    "application did not become ready",
    "signing in as owner failed",
    "setup step failed",
    "the browser could not be read",
    "the spend cap was reached",
    "no result within 25 actions",
  ]) assert.equal(classifyFlowResult({ status: "blocked", reason }), "environment_blocker", reason);
});

function failedResult(applicationLogs: {stream: string; text: string}[] = []) {
  return {
    name: "Checkout total",
    user: "owner",
    status: "failed",
    outcome: "application_failure",
    step: 2,
    stepText: "Check the discounted total is $75.00",
    url: "http://app.test/checkout",
    reason: "the page shows $125.00",
    history: [{ step: 2, summary: "check $75.00 shows", outcome: "failed" }],
    evidence: {
      consoleErrors: [{ text: "Checkout expected 7500 cents but received 12500", url: "http://app.test/checkout", line: 1, column: 1 }],
      networkFailures: [],
      applicationLogs,
    },
  };
}

function gatewayAnswer(value: { status: string; summary: string; citations: never[]|{ path: string; startLine: number; endLine: number; basis: string; }[]|{ path: string; startLine: number; endLine: number; basis: string; }[]|{ path: string; startLine: number; endLine: number; basis: string; }[]; }, inspect: (options: import("./gateway.ts").CompleteOptions) => void = () => {}, { runValidation = true } = {}) {
  const roles: string[] = [];
  const gateway = {
    roles,
    forRole(role: string) {
      roles.push(role);
      return {
        completeJson: async (options: import("./gateway.ts").CompleteOptions) => {
          inspect(options);
          if (runValidation) assert.deepEqual(options.validate!(value), []);
          return { value };
        },
      };
    },
  };
  return gateway as unknown as typeof gateway & import("./gateway.ts").GatewayClient;
}

test("a supported diagnosis uses the flows diagnosis role and only added lines exposed in parsed changed hunks", async () => {
  const answer = {
    status: "supported",
    summary: "The changed total calculation adds the discount instead of subtracting it.",
    citations: [{ path: "src/checkout-total.mjs", startLine: 2, endLine: 3, basis: "The observed $125 total is 100 + 25." }],
  };
  const gateway = gatewayAnswer(answer, ({ prompt, maxTokens }) => {
    assert.match(prompt!, /Checkout expected 7500 cents but received 12500/);
    assert.match(prompt!, /src\/checkout-total\.mjs/);
    assert.ok(maxTokens! <= 2000);
  });
  const diagnosis = await diagnoseFlow({ gateway, result: failedResult(), files, repo: "owner/repo", sha: "a".repeat(40) });
  assert.deepEqual(gateway.roles, ["flows_diagnosis"]);
  assert.deepEqual(diagnosis, answer);
  assert.deepEqual(changedHunks(files).flatMap((file) => file.addedLines), [2, 3]);
});

test("diagnosis redacts configured values before prompt budgets and before validating its returned answer", async () => {
  const configuredValue = "diagnosis-private-value-8d128b";
  const redact = createConfiguredSecretRedactor([configuredValue]);
  const sensitiveFiles = [{
    filename: `src/${configuredValue}.mjs`,
    status: "modified",
    patch: [
      "@@ -1 +1,2 @@",
      " export const oldValue = true;",
      `+export const currentValue = "${configuredValue}";`,
    ].join("\n"),
  }];
  const answer = {
    status: "supported",
    summary: `The runtime contained ${configuredValue}.`,
    citations: [{
      path: "src/[REDACTED].mjs",
      startLine: 2,
      endLine: 2,
      basis: `The captured signal contained ${configuredValue}.`,
    }],
  };
  const result = failedResult([{ stream: "stderr", text: configuredValue }]);
  result.reason = configuredValue;
  result.evidence.consoleErrors[0]!.text = configuredValue;
  const gateway = gatewayAnswer(answer, ({ prompt, validate }) => {
    assert.equal(prompt!.includes(configuredValue), false);
    assert.match(prompt!, /\[REDACTED\]/);
    assert.deepEqual(validate!(answer), []);
  }, { runValidation: false });
  const diagnosis = await diagnoseFlow({ gateway, result, files: sensitiveFiles, redact });
  assert.equal(JSON.stringify(diagnosis).includes(configuredValue), false);
  assert.deepEqual(diagnosis, {
    status: "supported",
    summary: "The runtime contained [REDACTED].",
    citations: [{
      path: "src/[REDACTED].mjs",
      startLine: 2,
      endLine: 2,
      basis: "The captured signal contained [REDACTED].",
    }],
  });
});

test("a model answer outside changed added lines is discarded after the answer and becomes inconclusive", async () => {
  for (const citation of [
    { path: "src/checkout-total.mjs", startLine: 1, endLine: 1, basis: "context only" },
    { path: "src/not-changed.mjs", startLine: 2, endLine: 2, basis: "not in the pull request" },
    { path: "src/checkout-total.mjs", startLine: 2, endLine: 4, basis: "range leaves the added lines" },
  ]) {
    const gateway = gatewayAnswer({ status: "supported", summary: "unsupported", citations: [citation] }, () => {}, { runValidation: false });
    assert.deepEqual(await diagnoseFlow({ gateway, result: failedResult(), files, repo: "owner/repo", sha: "a".repeat(40) }), {
      status: "inconclusive",
      summary: "The captured runtime evidence does not support a link to changed code.",
      citations: [],
    });
  }
});

test("missing application logs remain explicit and can produce an inconclusive diagnosis", async () => {
  const answer = { status: "inconclusive", summary: "No runtime signal identifies one changed line.", citations: [] };
  const gateway = gatewayAnswer(answer, ({ prompt }) => assert.match(prompt!, /"applicationLogs":\[\]/));
  assert.deepEqual(await diagnoseFlow({ gateway, result: failedResult([]), files, repo: "owner/repo", sha: "b".repeat(40) }), {
    status: "inconclusive",
    summary: "The captured runtime evidence does not support a link to changed code.",
    citations: [],
  });
});

test("an environment blocker never asks for a diagnosis and never becomes a product finding", async () => {
  let calls = 0;
  const gateway = { forRole: () => ({ completeJson: async () => { calls++; throw new Error("must not be called"); } }) };
  const result = { ...failedResult(), status: "blocked", outcome: "environment_blocker", reason: "application did not become ready" };
  assert.deepEqual(await diagnoseFlow({ gateway: gateway as unknown as import("./gateway.ts").GatewayClient, result, files, repo: "owner/repo", sha: "c".repeat(40) }), {
    status: "not_run",
    summary: "Diagnosis was not run because the flow was blocked by the test environment.",
    citations: [],
  });
  assert.equal(calls, 0);
});
