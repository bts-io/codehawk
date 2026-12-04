
import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as flows from "./flows.ts";
import { startBrowserWorker } from "./flows-browser.ts";
import { serveBrowserWorker } from "./flows-browser-worker.ts";
import { resolveConfig } from "./config.ts";
import { createSpend } from "./gateway.ts";
import { createInference } from "./inference.ts";
import { config, fixtureConfig, env, metadata, answer } from "../../../test/fixtures/inference.ts";
import type { BrowserPage, Chromium } from "./browser-types.ts";
import type { CompleteOptions, GatewayClient } from "./gateway.ts";
import type { RequestListener,} from "http";

const scratch = join(tmpdir(), "codehawk-review-fixes");
const image = `example/browser@sha256:${"a".repeat(64)}`;
const defaultImage = "mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27";
async function directory() {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "case-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => new Promise((done) => { server.close(done as (error?: Error) => void); server.closeAllConnections(); }));
  return `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
}
function child() {
  const process = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(signal?: string): boolean; pid?: number };
  process.stdin = new PassThrough(); process.stdout = new PassThrough(); process.stderr = new PassThrough();
  process.kill = () => { process.emit("exit", 0); return true; };
  return process;
}
const ok = () => ({ code: 0, signal: null, timedOut: false, stdout: "", stderr: "" });

test("report symlinks cannot overwrite outside targets", async () => {
  const cwd = await directory(); const outDir = join(cwd, "out");
  await mkdir(outDir);
  for (const name of ["results.json", "comment.md"]) {
    const outside = join(cwd, `outside-${name}`);
    await writeFile(outside, "unchanged");
    await symlink(outside, join(outDir, name));
  }
  await assert.rejects(flows.writeReports({ outDir, outputRoot: await realpath(outDir), record: {}, body: "report" }), /report.*(?:path|symlink)/i);
  for (const name of ["results.json", "comment.md"]) assert.equal(await readFile(join(cwd, `outside-${name}`), "utf8"), "unchanged");
});

test("report writes revalidate the original canonical output root", async () => {
  const cwd = await directory(); const outDir = join(cwd, "out"); const outside = join(cwd, "outside");
  await mkdir(outDir); await mkdir(outside);
  const outputRoot = await realpath(outDir);
  await rm(outDir, { recursive: true }); await symlink(outside, outDir);
  await assert.rejects(flows.writeReports({ outDir, outputRoot, record: {}, body: "report" }), /report.*path/i);
  await assert.rejects(readFile(join(outside, "results.json")), { code: "ENOENT" });
});

test("reports safely replace ordinary files without modifying hard-linked outside files", async () => {
  const cwd = await directory(); const outDir = join(cwd, "out"); await mkdir(outDir);
  await writeFile(join(outDir, "results.json"), "old");
  await link(join(outDir, "results.json"), join(cwd, "outside.json"));
  await flows.writeReports({ outDir, outputRoot: await realpath(outDir), record: { calls: 0 }, body: "report" });
  assert.deepEqual(JSON.parse(await readFile(join(outDir, "results.json"), "utf8")), { calls: 0 });
  assert.equal(await readFile(join(outDir, "comment.md"), "utf8"), "report");
  assert.equal(await readFile(join(cwd, "outside.json"), "utf8"), "old");
});

test("native redirect rejection is terminal, private, uncharged and releases its hold", async () => {
  let requests = 0; let sleeps = 0;
  const url = await listen((_req, res) => { requests++; res.writeHead(302, { location: "/private-provider-detail" }); res.end(); });
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["generate"] };
  const spend = createSpend(1);
  const client = createInference({ config: fixtureConfig(raw), env, metadata, spend, retries: 3,
    sleep: async () => { sleeps++; }, fetch: (_url, init) => fetch(url, init) });
  await assert.rejects(client.complete({ role: "pr_review", prompt: "hello", maxTokens: 20 }), (error: unknown) => {
    const e = error as Error & { kind?: string };
    assert.equal(e.name, "InferenceError"); assert.equal(e.kind, "http");
    assert.equal(e.cause, undefined); assert.doesNotMatch(String(error), /unexpected redirect|private-provider-detail|fetch failed/);
    return true;
  });
  assert.equal(requests, 1); assert.equal(sleeps, 0); assert.equal(spend.spent(), 0); assert.equal(spend.calls.length, 0);
  const hold = spend.reserve("probe", 1); spend.settle(hold, null);
});

for (const path of ["pr_review.model", "pr_review.reasoning_effort", "weekly.security_model", "weekly.bug_model", "weekly.confirm_fallback_model", "fix_issues.model", "fix_issues.reasoning_effort"]) {
  test(`repository migration refuses dotted and nested ${path}`, () => {
    const [section, field] = path.split(".") as [string, string];
    for (const raw of [{ [path]: "low" }, { [section]: { [field]: "low" } }]) {
      assert.throws(() => resolveConfig(raw), /Unknown config key/);
    }
  });
}
function playwright(order: string[]) {
  let url = "about:blank";
  const locator = { fill: async () => {}, click: async () => { order.push("click"); }, waitFor: async () => {}, ariaSnapshot: async () => "heading Overview" };
  (locator as typeof locator & { first: () => typeof locator }).first = () => locator;
  const page = { route: async () => {}, unroute: async () => {}, goto: async (next: string|{ toString: () => string; }) => { url = new URL(next, "http://app.test").href; },
    getByLabel: () => locator, getByRole: () => locator, locator: () => locator,
    waitForURL: async () => { order.push("signed in"); url = "http://app.test/app"; }, waitForLoadState: async () => {},
    url: () => url, title: async () => "Overview", video: () => null,
    screenshot: async ({ path }: { path: string }) => writeFile(path, "screenshot") };
  return { launch: async () => ({ newContext: async () => ({ newPage: async () => page, close: async () => { order.push("flow closed"); } }), close: async () => { order.push("browser closed"); } }) };
}
async function connectedWorker(cwd: string, order: string[] = [], loadPlaywright = async () => playwright(order) as unknown as Chromium) {
  const process = child();
  const serving = serveBrowserWorker({ input: process.stdin, output: process.stdout, loadPlaywright });
  const worker = await startBrowserWorker({ image, cwd, env: {}, botPath: cwd, spawn: () => process, exec: async () => ok() });
  onTestFinished(async () => { await worker.close(); await serving; });
  return worker;
}
const library = { signIn: { path: "/login", email_label: "Email", password_label: "Password", submit: "Continue", code_label: "Code", signed_in_path: "/app" },
  users: { owner: { email: "owner@example.test", password: "fixture", totp_secret: "secret" } },
  setups: { prepare: { script: "setup", about: "Prepare the example" } },
  flows: [{ name: "Overview", user: "owner", start: "/app", steps: ["Check heading"] }] };

test("a successful worker-driven flow crosses the coarse controller and worker RPC boundary", async () => {
  const cwd = await directory(); const originalCwd = process.cwd();
  process.chdir(cwd); onTestFinished(() => process.chdir(originalCwd));
  const order: string|string[]|undefined = []; const worker = await connectedWorker(cwd, order);
  await worker.launch();
  const actions = [{ step: 1, action: "click", role: "button", name: "Overview" }, { step: 1, action: "done" }];
  const result = await flows.runOne({ worker, flow: library.flows[0]!, library: library as unknown as import("./flows-spec.ts").Library, baseUrl: "http://app.test", outDir: join(cwd, "out"),
    gateway: { completeJson: async () => ({ value: actions.shift() })! }, log: () => {} });
  assert.equal(result.status, "passed"); assert.equal(result.history.length, 2);
  assert.ok(order.includes("signed in")); assert.ok(order.includes("flow closed"));
  assert.equal(await readFile(join(result.dir!, "final.png"), "utf8"), "screenshot");
});

for (const variant of ["relative", "outside", "symlink", "invalid-record"]) test(`recording readback refuses ${variant} worker paths and cleans up`, async () => {
  const cwd = await directory(); const dir = join(cwd, "out", "flow"); await mkdir(dir, { recursive: true });
  const outside = join(cwd, "outside.png"); await writeFile(outside, "outside"); await symlink(outside, join(dir, "escape.png"));
  const process = child(); const cleanup: string[][] = [];
  process.stdin.on("data", (bytes: { toString: () => string; }) => {
    const request = JSON.parse(bytes.toString());
    const videoPath = variant === "relative" ? "video.webm" : variant === "symlink" ? join(dir, "escape.png") : outside;
    const result = request.method === "finishFlow" ? variant === "invalid-record" ? {} : { videoPath, screenshotPath: null } : {};
    process.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
  });
  const worker = await startBrowserWorker({ image, cwd, env: {}, botPath: cwd, spawn: () => process, exec: async (_file: string, args: string[]) => { cleanup.push(args); return ok(); } });
  await worker.startFlow({ dir, baseUrl: "http://app.test" });
  await assert.rejects(worker.finishFlow(), /recording paths are invalid/); await worker.close();
  assert.equal(cleanup.length, 1); assert.deepEqual(cleanup[0]!.slice(0, 2), ["rm", "--force"]);
  await assert.rejects(worker.startFlow({ dir: cwd, baseUrl: "http://app.test" }), /recording directory is invalid/);
});

test("controller removes its container after an RPC timeout", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] }); onTestFinished(() => { vi.useRealTimers(); });
  const process = child(); const cleanup: string[][] = [];
  const worker = await startBrowserWorker({ image, cwd: "/workspace/app", env: {}, botPath: "/workspace/hawk", spawn: () => process,
    exec: async (_file: string, args: string[]) => { cleanup.push(args); return ok(); } });
  const rejected = assert.rejects(worker.launch(), /request timed out/);
  vi.advanceTimersByTime(120000); await rejected; await worker.close();
  assert.equal(cleanup.length, 1); assert.deepEqual(cleanup[0]!.slice(0, 2), ["rm", "--force"]);
});
for (const malformed of ["not-json", '{"id":1,"result":{},"extra":"private"}', '{"id":999,"result":{}}']) test("controller removes its container after malformed worker output", async () => {
  const process = child(); const cleanup: string[][] = [];
  process.stdin.on("data", () => process.stdout.write(`${malformed}\n`));
  const worker = await startBrowserWorker({ image, cwd: "/workspace/app", env: {}, botPath: "/workspace/hawk", spawn: () => process,
    exec: async (_file: string, args: string[]) => { cleanup.push(args); return ok(); } });
  await assert.rejects(worker.launch(), /invalid response/); await worker.close();
  assert.equal(cleanup.length, 1); assert.deepEqual(cleanup[0]!.slice(0, 2), ["rm", "--force"]);
});

test("readiness waits for a delayed app and bounds unavailable app attempts with safe errors", async () => {
  let requests = 0;
  const url = await listen((_req, res) => { res.writeHead(++requests < 3 ? 503 : 200); res.end("private body"); });
  await flows.waitForApplication(url, { intervalMs: 1 }); assert.equal(requests, 3);
  let attempts = 0;
  await assert.rejects(flows.waitForApplication(url, { attempts: 3, intervalMs: 1, fetch: async () => { attempts++; throw new Error("private detail"); } }), (error: unknown) => {
    const e = error as Error & { kind?: string };
    assert.equal((error as Error).message, "application did not become ready"); assert.equal(e.cause, undefined); return true;
  });
  assert.equal(attempts, 3);
});

for (const selected of [undefined, image, "example/browser:latest"]) test(`live runtime validates and uses the forwarded browser image: ${selected ?? "default"}`, async () => {
  const cwd = await directory(); const originalCwd = process.cwd(); const nativeFetch = globalThis.fetch;
  const calls: string[][] = []; const order: string[] = []; let serving;
  await writeFile(join(cwd, "flows.json"), JSON.stringify({ ...library, flows: [{ ...library.flows[0], setup: ["prepare"] }] }));
  await writeFile(join(cwd, "package.json"), JSON.stringify({ scripts: { setup: "node prepare.mjs" } }));
  let probes = 0;
  const url = await listen((_req, res) => {
    probes++;
    if (probes >= 3) order.push("ready");
    res.writeHead(probes < 3 ? 503 : 200); res.end();
  });
  await writeFile(join(cwd, "settings.json"), JSON.stringify({ provider: "cloudflare", base_url: "https://gateway.ai.cloudflare.com/v1/mock/mock", upstream: "openai", model: "gpt-5.6-luna" }));
  const runtimeEnv = { ...env, GITHUB_TOKEN: "fixture-read-token", CODEHAWK_GATEWAY_TOKEN: "fixture-key", CODEHAWK_APPLICATION_IMAGE: image,
    CODEHAWK_APPLICATION_COMMAND: '["node","server.mjs"]', ...(selected ? { PLAYWRIGHT_IMAGE: selected } : {}) };
  globalThis.fetch = (target, init) => {
    if (String(target).startsWith(url)) return nativeFetch(target, init);
    const path = new URL(String(target)).pathname;
    if (path === "/repos/local/checkout") return Promise.resolve(Response.json({ default_branch: "main" }));
    if (path === "/repos/local/checkout/contents/") return Promise.resolve(Response.json([]));
    if (path.includes("/contents/")) return Promise.resolve(Response.json({ message: "Not Found" }, { status: 404 }));
    return Promise.resolve(answer('{"step":1,"action":"done"}'));
  };
  process.chdir(cwd);
  try {
    const options = { spawn: (_file: string, args: string[]) => {
      calls.push(args); const process = child();
      runtimeEnv.PLAYWRIGHT_IMAGE = "changed-after-validation:latest";
      if (args.includes("/codehawk/dist/flows-browser-worker.mjs")) serving = serveBrowserWorker({ input: process.stdin, output: process.stdout,
        loadPlaywright: async () => { order.push("browser"); return playwright(order) as unknown as import("./browser-types.ts").Chromium; } });
      return process;
    }, exec: async (_file: string, args: string[]) => { calls.push(args); return ok(); }, readiness: { attempts: 3, intervalMs: 1 } };
    const run = flows.main(["--flows", "flows.json", "--local-out", "out", "--base-url", url, "--library", "--allow-setup", "--settings-file", "settings.json"], runtimeEnv, () => {}, options!);
    if (selected?.endsWith(":latest")) { await assert.rejects(run, /image|digest/); assert.equal(calls.length, 0); }
    else {
      assert.equal(await run, 0);
      const expected = selected ?? defaultImage;
      assert.equal(calls.filter((args) => args.includes(expected) && args[0] === "run" && args.some((arg: string) => arg.endsWith(":/codehawk:ro"))).length, 2);
      assert.equal(probes, 3);
      assert.ok(order.indexOf("ready") >= 0 && order.indexOf("ready") < order.indexOf("browser"));
      assert.equal(JSON.parse(await readFile(join(cwd, "out", "results.json"), "utf8")).results[0].status, "passed");
    }
  } finally { process.chdir(originalCwd); globalThis.fetch = nativeFetch; if (serving) await serving; }
});

test("readiness failure closes the managed application without starting the browser", async () => {
  const cwd = await directory(); const originalCwd = process.cwd(); const calls: string[][] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (target) => {
    const path = new URL(String(target)).pathname;
    if (path === "/repos/local/checkout") return Response.json({ default_branch: "main" });
    if (path === "/repos/local/checkout/contents/") return Response.json([]);
    if (path.includes("/contents/")) return Response.json({ message: "Not Found" }, { status: 404 });
    return answer('{"step":1,"action":"done"}');
  });
  await writeFile(join(cwd, "flows.json"), JSON.stringify(library));
  await writeFile(join(cwd, "settings.json"), JSON.stringify({ provider: "cloudflare", base_url: "https://gateway.ai.cloudflare.com/v1/mock/mock", upstream: "openai", model: "gpt-5.6-luna" }));
  process.chdir(cwd);
  try {
    assert.equal(await flows.main(["--flows", "flows.json", "--local-out", "out", "--library", "--settings-file", "settings.json"], {
      ...env, GITHUB_TOKEN: "fixture-read-token", CODEHAWK_GATEWAY_TOKEN: "fixture-key", CODEHAWK_APPLICATION_IMAGE: image,
      CODEHAWK_APPLICATION_COMMAND: '["node","server.mjs"]',
    }, () => {}, { spawn: (_file: string, args: string[]) => { calls.push(args); return child(); }, exec: async (_file: string, args: string[]) => { calls.push(args); return ok(); },
      readiness: { attempts: 2, intervalMs: 1, fetch: async () => { throw new Error("private startup error"); } } }), 1);
    assert.equal(calls.filter((args) => args[0] === "run").length, 1);
    assert.equal(calls.filter((args) => args[0] === "rm").length, 1);
    const results = JSON.parse(await readFile(join(cwd, "out", "results.json"), "utf8")).results;
    assert.ok(results.length > 0);
    for (const result of results) {
      assert.equal(result.status, "blocked");
      assert.equal(result.outcome, "environment_blocker");
      assert.equal(result.reason, "application did not become ready");
    }
  } finally { process.chdir(originalCwd); }
});

async function containerFlowFixture() {
  const cwd = await directory();
  const originalCwd = process.cwd();
  await writeFile(join(cwd, "flows.json"), JSON.stringify({ ...library, flows: [
    { ...library.flows[0], steps: ["Open the overview", "Open the app"] },
    { ...library.flows[0], name: "Settings" },
    { ...library.flows[0], name: "Activity" },
  ] }));
  process.chdir(cwd);
  onTestFinished(() => process.chdir(originalCwd));
  const github = {
    async request(_method: string, path: string) {
      if (path === "/repos/owner/repo") return { data: { default_branch: "main" }, status: 200 };
      if (path.startsWith("/repos/owner/repo/contents/.github/codehawk.json")) {
        return { data: { content: Buffer.from(JSON.stringify({ provider: "openai", model: "fixture-model" })).toString("base64") }, status: 200 };
      }
      if (path.startsWith("/repos/owner/repo/pulls/42/files")) {
        return { data: [{ filename: "e2e-server.mjs", status: "modified", patch: "@@ -1 +1 @@\n-return overview.count;\n+return missing.count;" }], status: 200 };
      }
      throw new Error(`unexpected path ${path}`);
    },
    async comment(): Promise<never> { throw new Error("the run stage must not post comments"); },
  };
  const runtime = {
    CODEHAWK_FLOWS_STAGE: "run", RUNNER_TEMP: cwd, GITHUB_REPOSITORY: "owner/repo", PR_NUMBER: "42",
    CODEHAWK_OPENAI_API_KEY: "fixture-provider-key", CODEHAWK_APPLICATION_IMAGE: image,
    CODEHAWK_APPLICATION_COMMAND: '["node","e2e-server.mjs"]',
  };
  const run = (deps: Parameters<typeof flows.main>[3]) => flows.main(["--library", "--flows", "flows.json", "--base-url", "http://app.test"], runtime, () => {}, {
    github, exec: async () => ok(), store: { put: async (path) => `https://media.example.test/${path}` }, ...deps,
  });
  const readOutput = (file: string) => readFile(join(cwd, ".codehawk-flows", file), "utf8");
  return { cwd, run, readOutput };
}

test("a container crash after readiness fails the active flow with evidence and skips later flows", async () => {
  const { cwd, run, readOutput } = await containerFlowFixture();
  const app = child();
  const order: string[] = [];
  const driver = vi.fn<GatewayClient["completeJson"]>()
    .mockResolvedValueOnce({ value: { step: 1, action: "click", role: "button", name: "Overview" } })
    .mockResolvedValueOnce({ value: { step: 2, action: "goto", url: "/crash" } })
    .mockResolvedValue({ value: { step: 2, action: "done" } });
  const diagnosis = vi.fn(async (_options: CompleteOptions) => ({ value: {
    status: "supported", summary: "The app reads count from an undefined value.",
    citations: [{ path: "e2e-server.mjs", startLine: 1, endLine: 1, basis: "The exception names the count property." }],
  } }));
  const code = await run({
    spawn: () => app,
    readiness: { fetch: async () => { app.stdout.write("Ready\n"); return new Response("Ready"); } },
    startBrowser: () => connectedWorker(cwd, order, async () => ({
      async launch() {
        const browser = await playwright(order).launch();
        return {
          ...browser,
          async newContext({ recordVideo }) {
            const context = await browser.newContext();
            const page = await context.newPage();
            const events = new EventEmitter();
            const video = join(recordVideo.dir, "capture.webm");
            return {
              async newPage() {
                return {
                  ...page,
                  on: events.on.bind(events),
                  video: () => ({ path: async () => video }),
                  async goto(url: string) {
                    await page.goto(url);
                    if (new URL(page.url()).pathname !== "/crash") return;
                    events.emit("console", { type: () => "error", text: () => "App connection lost", location: () => ({ url: page.url() }) });
                    events.emit("requestfailed", { url: page.url, method: () => "GET", resourceType: () => "document", failure: () => ({ errorText: "net::ERR_CONNECTION_RESET" }) });
                    app.stdout.write("GET /crash\n");
                    app.emit("exit", 1);
                    app.stderr.write("TypeError: Cannot read properties of undefined (reading 'count')\n    at e2e-server.mjs:1:1\nfixture-provider-key\n");
                    throw new Error("connection reset");
                  },
                } as unknown as BrowserPage;
              },
              async close() { await context.close(); await writeFile(video, "finished recording"); },
            };
          },
        };
      },
    })),
    gateway: { completeJson: driver, forRole: (role) => ({ completeJson: role === "flows_diagnosis" ? diagnosis : driver }) },
  });

  assert.equal(code, 1);
  const json = await readOutput("results.json");
  const { results } = JSON.parse(json);
  assert.equal(results.length, 3);
  const [failed, ...later] = results;
  assert.equal(failed.outcome, "application_failure");
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "The application container exited during this flow.");
  assert.equal(failed.step, 2);
  assert.equal(failed.history.length, 2);
  assert.equal(failed.history[0].outcome, "ok");
  assert.match(failed.history[1].outcome, /^error:/);
  assert.equal(failed.evidence.consoleErrors[0].text, "App connection lost");
  assert.equal(failed.evidence.networkFailures[0].error, "net::ERR_CONNECTION_RESET");
  assert.deepEqual(failed.evidence.applicationLogs, [
    { stream: "stdout", text: "GET /crash\n" },
    { stream: "stderr", text: "TypeError: Cannot read properties of undefined (reading 'count')\n    at e2e-server.mjs:1:1\n[REDACTED]\n" },
  ]);
  assert.match(failed.videoUrl, /\/overview\/video\.webm$/);
  assert.match(failed.screenshotUrl, /\/overview\/final\.png$/);
  assert.equal(await readOutput("overview/video.webm"), "finished recording");
  assert.deepEqual(order.slice(-2), ["flow closed", "browser closed"]);
  for (const result of later) {
    assert.equal(result.outcome, "not_run");
    assert.equal(result.reason, "Not run because the application exited during an earlier flow.");
    assert.equal(result.diagnosis.status, "not_run");
    assert.deepEqual(result.history, []);
    assert.deepEqual(result.evidence.applicationLogs, []);
  }
  assert.equal(driver.mock.calls.length, 2);
  assert.equal(diagnosis.mock.calls.length, 1);
  assert.equal(failed.diagnosis.status, "supported");
  const prompt = diagnosis.mock.calls[0]![0].prompt!;
  assert.match(prompt, /TypeError: Cannot read properties of undefined/);
  assert.match(prompt, /e2e-server\.mjs:1:1/);
  assert.match(prompt, /return missing\.count/);
  assert.match(prompt, /\[REDACTED\]/);
  const comment = await readOutput("comment.md");
  assert.match(comment, /1 application failure, 0 environment blockers, 2 not run/);
  assert.match(comment, /Settings \| owner \| Could not complete \| Not run because the application exited during an earlier flow\./);
  assert.match(comment, /Application failure: The app reads count from an undefined value\./);
  assert.doesNotMatch(`${json}${prompt}${comment}`, /fixture-provider-key/);
});

test.each([
  { failure: "exit before readiness", stderr: "app exited before it was ready\n", reason: "application container exited before the flows finished" },
  { failure: "image pull failure", stderr: "docker: manifest unknown\n", reason: "application container exited before the flows finished" },
  { failure: "container start failure", stderr: "docker: could not start container\n", reason: "application container could not start" },
])("$failure remains an environment blocker", async ({ failure, stderr, reason }) => {
  const { run, readOutput } = await containerFlowFixture();
  const app = child();
  const startBrowser = vi.fn(async () => { throw new Error("the browser must not start"); });
  const completeJson = vi.fn(async () => { throw new Error("a model must not be called"); });
  const code = await run({
    spawn: () => {
      if (failure !== "exit before readiness") queueMicrotask(() => {
        app.stderr.write(stderr);
        if (failure === "container start failure") app.emit("error", new Error("spawn failed"));
        else app.emit("exit", 125);
      });
      return app;
    },
    readiness: { attempts: 1, fetch: async () => {
      app.stderr.write(stderr);
      app.emit("exit", 1);
      return new Response("Starting", { status: 503 });
    } },
    startBrowser,
    gateway: { completeJson, forRole: () => ({ completeJson }) },
  });
  assert.equal(code, 1);
  assert.equal(startBrowser.mock.calls.length, 0);
  assert.equal(completeJson.mock.calls.length, 0);
  const { results } = JSON.parse(await readOutput("results.json"));
  assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.outcome, "environment_blocker");
    assert.equal(result.reason, reason);
    assert.equal(result.diagnosis.status, "not_run");
  }
  assert.deepEqual(results[0].evidence.applicationLogs, [{ stream: "stderr", text: stderr }]);
});

test("documented local flow output remains inside the checkout", async () => {
  const doc = await readFile(new URL("../../../docs/development.md", import.meta.url), "utf8");
  const output = /--local-out\s+(\S+)/.exec(doc)?.[1];
  assert.ok(output); assert.ok(resolve("/workspace/app", output).startsWith("/workspace/app/"));
});

for (const explicit of [false, true]) test(`local flows read ${explicit ? "the supplied default-branch settings copy" : "working tree settings"} without GitHub credentials`, async () => {
  const cwd = await directory(); const originalCwd = process.cwd();
  await mkdir(join(cwd, ".github"));
  await writeFile(join(cwd, "flows.json"), JSON.stringify(library));
  const settings = (cap: number) => JSON.stringify({ provider: "openai", model: "gpt-4.1", caps: { flows: cap } });
  await writeFile(join(cwd, ".github/codehawk.json"), settings(0.25));
  const trusted = join(cwd, "default-branch-settings.json");
  await writeFile(trusted, settings(0.75));
  const requests: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (target) => {
    const url = String(target); requests.push(url);
    assert.ok(url.startsWith("https://api.openai.com/"), "only the fake provider probe is allowed");
    return Response.json({ id: "gpt-4.1" });
  });
  process.chdir(cwd);
  try {
    assert.equal(await flows.main(["--flows", "flows.json", "--local-out", "out", "--library", ...(explicit ? ["--settings-file", trusted] : [])], {
      CODEHAWK_OPENAI_API_KEY: "fixture-key", CODEHAWK_APPLICATION_IMAGE: image,
      CODEHAWK_APPLICATION_COMMAND: '["node","server.mjs"]',
    }, () => {}, { spawn: () => child(), exec: async () => ok(),
      readiness: { attempts: 1, fetch: async () => { throw new Error("unavailable fixture app"); } } }), 1);
    const report = JSON.parse(await readFile(join(cwd, "out/results.json"), "utf8"));
    assert.equal(report.cap, explicit ? 0.75 : 0.25);
    assert.ok(report.results.every((result: { status: string }) => result.status === "blocked"));
    assert.equal(requests.length, 1);
  } finally { process.chdir(originalCwd); }
});
