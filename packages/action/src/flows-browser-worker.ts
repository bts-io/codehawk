import type { BrowserBypass } from "./flows-preview.ts";
import { bypassHeadersFor } from "./flows-preview.ts";
import type { Readable, Writable } from "node:stream";
import type { BrowserInstance, BrowserContext, BrowserPage, Chromium, BrowserRequest, BrowserResponse, ConsoleMessage, ConsoleEvidence, NetworkEvidence } from "./browser-types.ts";
import type { SignInConfig, TestUser, FlowAction } from "./flows-spec.ts";
interface WorkerRequest { id: number; method: string; params: Record<string, unknown> }
interface DispatchParams { bypass?: BrowserBypass | null; baseUrl?: string; dir?: string; signIn?: SignInConfig; user?: TestUser; action?: FlowAction }
import { mkdir, rename } from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { perform, signIn, ACTION_TIMEOUT_MS } from "./flows-run.ts";
import { actionProblems } from "./flows-spec.ts";
import type { PathLike } from "fs";

const LINE_CAP = 1024 * 1024;
const EVIDENCE_CAP = 50;
const TEXT_CAP = 2000;
const PARAMS: Record<string, string[]> = {
  launch: [], startFlow: ["baseUrl", "dir"], signIn: ["signIn", "user"], readPage: [],
  perform: ["action", "baseUrl"], finishFlow: [], close: [],
};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => record(value) && Object.keys(value).length === keys.length && keys.every((key: PropertyKey) => Object.hasOwn(value, key));
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const evidenceText = (value: unknown) => {
  const normalized = typeof value === "string" ? value : "";
  return normalized.length <= TEXT_CAP ? normalized : null;
};
const appUrl = (value: unknown) => {
  try { const url = new URL(value as string); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
};

async function loadCheckoutPlaywright(): Promise<Chromium> {
  const require = createRequire(join(process.cwd(), "package.json"));
  const module = await import(pathToFileURL(require.resolve("@playwright/test")).href);
  return module.chromium ?? module.default.chromium;
}

function valid(request: unknown): request is WorkerRequest {
  if (!exact(request, ["id", "method", "params"]) || !Number.isSafeInteger(request.id) || (request.id as number) <= 0 || typeof request.method !== "string" ||
      !Object.hasOwn(PARAMS, request.method)) return false;
  if (request.method === "startFlow") {
    if (!exact(request.params, ["baseUrl", "dir"]) && !exact(request.params, ["baseUrl", "dir", "bypass"])) return false;
  } else if (!exact(request.params, PARAMS[request.method]!)) return false;
  const p = request.params as Record<string, unknown>;
  switch (request.method) {
    case "startFlow": {
      if (!appUrl(p.baseUrl) || !text(p.dir) || !isAbsolute(p.dir)) return false;
      if (Object.hasOwn(p, "bypass") && p.bypass !== null) {
        const b = p.bypass;
        if (!exact(b, ["origin", "headers"]) || b.origin !== new URL(p.baseUrl as string).origin ||
            !String(b.origin).startsWith("https:") || !record(b.headers) || !Object.keys(b.headers).length ||
            !Object.entries(b.headers).every(([key, value]) => ["x-vercel-protection-bypass", "cf-access-client-id", "cf-access-client-secret"].includes(key) &&
              typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\r\n\0]/.test(value))) return false;
      }
      const part = relative(process.cwd(), resolve(p.dir!));
      return part !== "" && part !== ".." && !part.startsWith("../") && !isAbsolute(part);
    }
    case "signIn":
      return record(p.signIn) && ["path", "email_label", "password_label", "submit", "code_label", "signed_in_path"].every((key) => text((p.signIn as Record<string, unknown>)[key])) &&
        record(p.user) && ["email", "password", "totp_secret"].every((key) => text((p.user as Record<string, unknown>)[key]));
    case "perform":
      return appUrl(p.baseUrl) && actionProblems(p.action, Number.MAX_SAFE_INTEGER).length === 0;
    default: return true;
  }
}

export async function serveBrowserWorker({ input = process.stdin, output = process.stdout, loadPlaywright = loadCheckoutPlaywright }: { input?: Readable; output?: Writable; loadPlaywright?: () => Promise<Chromium> } = {}) {
  let browser: BrowserInstance | undefined;
  let context: BrowserContext | undefined;
  let page: BrowserPage | undefined;
  let dir: string | undefined;
  let baseUrl: string | undefined;
  let bypass: BrowserBypass | null = null;
  let consoleErrors: ConsoleEvidence[] = [];
  let networkFailures: NetworkEvidence[] = [];
  let finished = false;
  let buffer = Buffer.alloc(0);
  const reply = (value: unknown) => output.write(`${JSON.stringify(value)}\n`);
  const error = (id: number | null, code: string) => reply({ id, error: { code, message: code === "INVALID_REQUEST" ? "Invalid browser request" : "Browser operation failed" } });
  const keep = <T>(entries: T[], entry: T) => {
    entries.push(entry);
    if (entries.length > EVIDENCE_CAP) entries.splice(0, entries.length - EVIDENCE_CAP);
  };
  const relevantRequest = (request: BrowserRequest, requestUrl?: string) => {
    try {
      const url = requestUrl ?? request.url();
      return ["document", "xhr", "fetch"].includes(request.resourceType()) && new URL(url).origin === new URL(baseUrl!).origin;
    } catch { return false; }
  };
  const onConsole = (message: ConsoleMessage) => {
    try {
      if (message.type() !== "error") return;
      const location = message.location?.() ?? {};
      const messageText = evidenceText(message.text());
      const url = evidenceText(location.url);
      if (messageText === null || url === null) return;
      keep(consoleErrors, {
        text: messageText,
        url,
        line: Number.isSafeInteger(location.lineNumber) && location.lineNumber! >= 0 ? location.lineNumber! + 1 : null,
        column: Number.isSafeInteger(location.columnNumber) && location.columnNumber! >= 0 ? location.columnNumber! + 1 : null,
      });
    } catch { /* Malformed browser evidence is ignored. */ }
  };
  const onRequestFailed = (request: BrowserRequest) => {
    try {
      if (!relevantRequest(request)) return;
      const method = evidenceText(request.method());
      const url = evidenceText(request.url());
      const requestError = evidenceText(request.failure()?.errorText);
      if (method === null || url === null || requestError === null) return;
      keep(networkFailures, { kind: "request", method, url, status: null, error: requestError });
    } catch { /* Malformed browser evidence is ignored. */ }
  };
  const onResponse = (response: BrowserResponse) => {
    try {
      const status = response.status();
      const request = response.request();
      if (!Number.isSafeInteger(status) || status < 400 || !relevantRequest(request, response.url())) return;
      const method = evidenceText(request.method());
      const url = evidenceText(response.url());
      if (method === null || url === null) return;
      keep(networkFailures, { kind: "response", method, url, status, error: "" });
    } catch { /* Malformed browser evidence is ignored. */ }
  };
  async function closeFlow() {
    const current = context;
    context = undefined;
    page = undefined;
    bypass = null;
    if (current) await current.close();
  }
  async function close() {
    try { await closeFlow(); }
    finally { const current = browser; browser = undefined; if (current) await current.close(); }
  }
  async function dispatch(method: string, p: DispatchParams) {
    switch (method) {
      case "launch":
        if (browser) throw new Error("already launched");
        browser = await (await loadPlaywright()).launch();
        return {};
      case "startFlow":
        if (!browser || context) throw new Error("invalid flow state");
        dir = resolve(p.dir!);
        baseUrl = p.baseUrl!;
        await mkdir(dir, { recursive: true });
        context = await browser.newContext({ baseURL: baseUrl, viewport: { width: 1280, height: 720 }, recordVideo: { dir, size: { width: 1280, height: 720 } } });
        bypass = p.bypass ?? null;
        if (bypass) {
          const flowBypass = bypass;
          await context.route!("**/*", async (route) => {
            const extra = bypassHeadersFor(flowBypass, route.request().url());
            if (!Object.keys(extra).length) { await route.continue(); return; }
            try {
              const response = await route.fetch({ headers: { ...route.request().headers(), ...extra }, maxRedirects: 0, timeout: 60_000 });
              await route.fulfill({ response });
            } catch { await route.abort().catch(() => {}); }
          });
        }
        page = await context.newPage();
        consoleErrors = [];
        networkFailures = [];
        page.on?.("console", onConsole);
        page.on?.("requestfailed", onRequestFailed);
        page.on?.("response", onResponse);
        return {};
      case "signIn":
        if (!page) throw new Error("no page");
        await signIn(page, p.signIn!, p.user!, { extraHeaders: (url) => bypassHeadersFor(bypass, url) });
        return {};
      case "readPage": {
        if (!page) throw new Error("no page");
        const snapshot = await page.locator("body").ariaSnapshot({ timeout: ACTION_TIMEOUT_MS }).catch(() => "[snapshot failed]");
        return { url: page.url(), title: await page.title().catch(() => ""), snapshot };
      }
      case "perform":
        if (!page || p.baseUrl !== baseUrl) throw new Error("invalid page state");
        return perform(page, p.action!, baseUrl!);
      case "finishFlow": {
        if (!page) throw new Error("no page");
        const screenshotPath = join(dir!, "final.png");
        const screenshot = await page.screenshot({ path: screenshotPath, fullPage: false }).then(() => screenshotPath, () => null);
        const capturedConsoleErrors = [...consoleErrors];
        const capturedNetworkFailures = [...networkFailures];
        const video = page.video();
        await closeFlow();
        const videoPath = video ? await video.path().then(async (path: PathLike) => {
          const target = join(dir!, "video.webm");
          await rename(path, target);
          return target;
        }).catch(() => null) : null;
        return { videoPath, screenshotPath: screenshot, consoleErrors: capturedConsoleErrors, networkFailures: capturedNetworkFailures };
      }
      case "close":
        finished = true;
        await close();
        return {};
    }
  }
  async function line(bytes: Buffer) {
    let request;
    try { request = JSON.parse(bytes.toString("utf8")); } catch { error(null, "INVALID_REQUEST"); return; }
    if (!valid(request)) { error(Number.isSafeInteger(request?.id) && request.id > 0 ? request.id : null, "INVALID_REQUEST"); return; }
    try {
      const result = await dispatch(request.method, request.params as DispatchParams);
      const response = { id: request.id, result };
      if (Buffer.byteLength(JSON.stringify(response)) > LINE_CAP) error(request.id, "BROWSER_ERROR");
      else reply(response);
    } catch { error(request.id, "BROWSER_ERROR"); }
  }
  try {
    for await (const chunk of input) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, start)) {
        if (buffer.length + at - start > LINE_CAP) { error(null, "INVALID_REQUEST"); return; }
        await line(Buffer.concat([buffer, bytes.subarray(start, at)]));
        buffer = Buffer.alloc(0);
        if (finished) return;
        start = at + 1;
      }
      if (buffer.length + bytes.length - start > LINE_CAP) { error(null, "INVALID_REQUEST"); return; }
      buffer = Buffer.concat([buffer, bytes.subarray(start)]);
    }
    if (buffer.length) await line(buffer);
  } finally { await close().catch(() => {}); }
}
