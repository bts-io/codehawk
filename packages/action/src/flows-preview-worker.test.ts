import type { BrowserPage, RouteResponse } from "./browser-types.ts";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { serveBrowserWorker } from "./flows-browser-worker.ts";
import { signIn } from "./flows-run.ts";

const BYPASS = "fixture-bypass-value-7c41e2";
const ORIGIN = "https://shop.vercel.app";

type Handler = (route: FakeRoute) => Promise<void>;
interface FakeRoute { request(): { url(): string; headers(): Record<string, string> }; fetch(options: Record<string, unknown>): Promise<RouteResponse>; fulfill(options: Record<string, unknown>): Promise<unknown>; continue(options?: unknown): Promise<unknown>; abort(): Promise<unknown>; fallback?(): Promise<unknown> }

function fakeRoute(url: string, log: unknown[]): FakeRoute {
  const response = { status: () => 200, headers: () => ({}) };
  return {
    request: () => ({ url: () => url, headers: () => ({ accept: "text/html" }) }),
    fetch: async (options) => { log.push(["fetch", url, options]); return response; },
    fulfill: async (options) => { log.push(["fulfill", url, options.response === response]); },
    continue: async (options) => { log.push(["continue", url, options ?? null]); },
    abort: async () => { log.push(["abort", url]); },
  };
}

async function runWorker(requests: unknown[], routes: { pattern: string; handler: Handler }[] = []) {
  const cwd = await mkdtemp(join(process.cwd(), ".hawk-preview-worker-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "flow");
  await mkdir(dir);
  const page = new EventEmitter() as EventEmitter & BrowserPage;
  page.video = () => null;
  page.screenshot = async () => {};
  const context = {
    newPage: async () => page,
    close: async () => {},
    route: async (pattern: string, handler: Handler) => { routes.push({ pattern, handler }); },
  };
  const browser = { newContext: async () => context, close: async () => {} };
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => text += chunk.toString());
  const serving = serveBrowserWorker({ input, output, loadPlaywright: async () => ({ launch: async () => browser }) });
  const lines = (requests as Record<string, unknown>[]).map((request) => JSON.stringify(request).replace("__DIR__", dir));
  input.end(`${lines.join("\n")}\n`);
  await serving;
  return { replies: text.trim().split("\n").map((line) => JSON.parse(line) as { id: number; result?: unknown; error?: { code: string } }), routes, dir };
}

const startFlow = (params: Record<string, unknown>) => ({ id: 2, method: "startFlow", params: { baseUrl: ORIGIN, dir: "__DIR__", ...params } });

test("a bypass routes only preview-origin requests through a fetch that adds the header and never follows redirects", async () => {
  const { replies, routes } = await runWorker([
    { id: 1, method: "launch", params: {} },
    startFlow({ bypass: { origin: ORIGIN, headers: { "x-vercel-protection-bypass": BYPASS } } }),
    { id: 3, method: "close", params: {} },
  ]);
  assert.deepEqual(replies.find((reply) => reply.id === 2), { id: 2, result: {} });
  assert.equal(routes.length, 1);
  assert.equal(routes[0]!.pattern, "**/*");
  const log: unknown[] = [];
  await routes[0]!.handler(fakeRoute(`${ORIGIN}/app`, log));
  await routes[0]!.handler(fakeRoute("https://cdn.example.test/app.js", log));
  await routes[0]!.handler(fakeRoute("http://shop.vercel.app/app", log));
  assert.deepEqual(log, [
    ["fetch", `${ORIGIN}/app`, { headers: { accept: "text/html", "x-vercel-protection-bypass": BYPASS }, maxRedirects: 0, timeout: 60_000 }],
    ["fulfill", `${ORIGIN}/app`, true],
    ["continue", "https://cdn.example.test/app.js", null],
    ["continue", "http://shop.vercel.app/app", null],
  ]);
});

test("container flows and bypass-free previews install no route", async () => {
  for (const params of [{}, { bypass: null }]) {
    const { replies, routes } = await runWorker([
      { id: 1, method: "launch", params: {} },
      startFlow(params),
      { id: 3, method: "close", params: {} },
    ]);
    assert.deepEqual(replies.find((reply) => reply.id === 2), { id: 2, result: {} });
    assert.equal(routes.length, 0);
  }
});

test("the worker refuses a bypass for another origin, a plain http origin, or an unknown header", async () => {
  const refused = [
    { origin: "https://other.vercel.app", headers: { "x-vercel-protection-bypass": BYPASS } },
    { origin: "http://shop.vercel.app", headers: { "x-vercel-protection-bypass": BYPASS } },
    { origin: ORIGIN, headers: { authorization: `Bearer ${BYPASS}` } },
    { origin: ORIGIN, headers: { "x-vercel-protection-bypass": "two\nlines" } },
    { origin: ORIGIN, headers: {} },
    { origin: ORIGIN, headers: { "x-vercel-protection-bypass": BYPASS }, extra: true },
  ];
  for (const bypass of refused) {
    const { replies, routes } = await runWorker([
      { id: 1, method: "launch", params: {} },
      startFlow({ bypass }),
      { id: 3, method: "close", params: {} },
    ]);
    assert.equal(replies.find((reply) => reply.id === 2)?.error?.code, "INVALID_REQUEST", JSON.stringify(bypass));
    assert.equal(routes.length, 0);
  }
  const http = await runWorker([
    { id: 1, method: "launch", params: {} },
    { id: 2, method: "startFlow", params: { baseUrl: "http://shop.vercel.app", dir: "__DIR__", bypass: { origin: "http://shop.vercel.app", headers: { "x-vercel-protection-bypass": BYPASS } } } },
    { id: 3, method: "close", params: {} },
  ]);
  assert.equal(http.replies.find((reply) => reply.id === 2)?.error?.code, "INVALID_REQUEST");
});

test("the sign-in rate-limit route keeps the bypass header on preview-origin requests only", async () => {
  const handlers: Handler[] = [];
  const locator = { first: () => locator, or: () => locator, fill: async () => {}, click: async () => {}, waitFor: async () => {}, innerText: async () => "", ariaSnapshot: async () => "" };
  const page = {
    route: async (_pattern: string, handler: Handler) => { handlers.push(handler); },
    unroute: async () => {},
    goto: async () => {},
    getByLabel: () => locator,
    getByRole: () => locator,
    getByText: () => locator,
    locator: () => locator,
    waitForURL: async () => {},
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    keyboard: { press: async () => {} },
    url: () => `${ORIGIN}/app`,
    title: async () => "",
  };
  const extraHeaders = (url: string) => new URL(url).origin === ORIGIN ? { "x-vercel-protection-bypass": BYPASS } : {};
  await signIn(page as never, { path: "/sign-in", email_label: "Email", password_label: "Password", submit: "Sign in", code_label: "Code", signed_in_path: "/app" },
    { email: "owner@example.test", password: "fixture-only-password", totp_secret: "fixture-only-totp-seed" } as never, { extraHeaders });
  assert.equal(handlers.length, 1);
  const log: unknown[] = [];
  await handlers[0]!(fakeRoute(`${ORIGIN}/api/auth/sign-in`, log));
  await handlers[0]!(fakeRoute("https://idp.example.test/api/auth/token", log));
  assert.deepEqual(log[0], ["fetch", `${ORIGIN}/api/auth/sign-in`, { timeout: 60_000, headers: { accept: "text/html", "x-vercel-protection-bypass": BYPASS }, maxRedirects: 0 }]);
  assert.deepEqual(log[2], ["fetch", "https://idp.example.test/api/auth/token", { timeout: 60_000 }]);
});
