import type { BrowserBypass } from "./flows-preview.ts";
import type { BrowserChild, BrowserSpawn, BrowserWorker, BrowserRecording, PageState } from "./browser-types.ts";
import type { Exec } from "./child-sandbox.ts";
import type { SignInConfig, TestUser, FlowAction } from "./flows-spec.ts";
import { spawn as nativeSpawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { sandboxCommand, stopSandbox } from "./child-sandbox.ts";

const RPC_TIMEOUT_MS = 120_000;
const CLOSE_TIMEOUT_MS = 5000;
const LINE_CAP = 1024 * 1024;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => record(value) && Reflect.ownKeys(value).length === keys.length &&
  keys.every((key: PropertyKey) => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every((key) => typeof key === "string" && keys.includes(key));
const boundedText = (value: unknown) => typeof value === "string" && value.length <= 2000;
const location = (value: unknown) => value === null || (Number.isSafeInteger(value) && (value as number) > 0);
const validConsole = (entry: unknown) => exact(entry, ["text", "url", "line", "column"]) && boundedText(entry.text) && boundedText(entry.url) &&
  location(entry.line) && location(entry.column);
const validNetwork = (entry: unknown) => exact(entry, ["kind", "method", "url", "status", "error"]) &&
  ["request", "response"].includes(entry.kind as string) && boundedText(entry.method) && boundedText(entry.url) && boundedText(entry.error) &&
  (entry.kind === "request" ? entry.status === null : Number.isSafeInteger(entry.status) && (entry.status as number) >= 400);
const validEvidence = (value: unknown, check: (entry: unknown) => boolean) => Array.isArray(value) && value.length <= 50 && value.every(check);
const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith("../") && !isAbsolute(part);
};
const failure = (message: string) => new Error(`browser worker ${message}`);

export async function startBrowserWorker({ image = "mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27", cwd, env, names = [], botPath, spawn = nativeSpawn, exec }: { image?: string; cwd: string; env: NodeJS.ProcessEnv; names?: string[]; botPath?: string; spawn?: BrowserSpawn; exec?: Exec | undefined }): Promise<BrowserWorker> {
  if (!botPath) throw failure("requires botPath");
  const command = sandboxCommand({ image, cwd, env, names, botPath, args: ["node", "/codehawk/dist/flows-browser-worker.mjs"] });
  command.args.splice(1, 0, "-i");
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> }>();
  let nextId = 1;
  let child: BrowserChild | undefined;
  let fatal: Error | undefined;
  let cleanup: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let buffer = Buffer.alloc(0);
  let flowDir: string | undefined;
  const rejectPending = (error: Error) => {
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(error); }
    pending.clear();
  };
  const stop = () => cleanup ??= (async () => {
    try { await stopSandbox(command, { exec }); } catch { /* Cleanup errors contain no usable browser result. */ }
    finally {
      child?.stdin?.end();
      if (child?.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      } else child?.kill("SIGKILL");
    }
  })();
  const fail = (message: string) => {
    fatal ??= failure(message);
    rejectPending(fatal);
    void stop();
  };
  function response(line: string) {
    let reply;
    try { reply = JSON.parse(line); } catch { fail("returned an invalid response"); return; }
    const keys = record(reply) ? Object.keys(reply) : [];
    const hasResult = record(reply) && Object.hasOwn(reply, "result");
    const hasError = record(reply) && Object.hasOwn(reply, "error");
    if (!Number.isSafeInteger(reply?.id) || !pending.has(reply.id) || keys.length !== 2 || hasResult === hasError || !keys.includes("id") ||
        (hasError && (!record(reply.error) || Object.keys(reply.error).length !== 2 || typeof reply.error.code !== "string" || typeof reply.error.message !== "string"))) {
      fail("returned an invalid response"); return;
    }
    const call = pending.get(reply.id)!;
    pending.delete(reply.id);
    clearTimeout(call.timer);
    if (hasError) call.reject(failure(reply.error.code === "INVALID_REQUEST" ? "refused a request" : "operation failed"));
    else call.resolve(reply.result);
  }
  try {
    child = spawn(command.file, command.args, { cwd, env: command.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    child.on("error", () => fail("could not start"));
    child.on("exit", () => fail("exited"));
    child.on("close", () => fail("exited"));
    child.stdin?.on("error", () => fail("input closed"));
    child.stdout?.on("error", () => fail("output closed"));
    child.stdout?.on("end", () => fail("output closed"));
    child.stderr?.on("error", () => fail("output closed"));
    child.stderr?.resume();
    child.stdout?.on("data", (chunk) => {
      if (fatal) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, start)) {
        if (buffer.length + at - start > LINE_CAP) { fail("returned an oversized response"); return; }
        response(Buffer.concat([buffer, bytes.subarray(start, at)]).toString("utf8"));
        buffer = Buffer.alloc(0);
        if (fatal) return;
        start = at + 1;
      }
      if (buffer.length + bytes.length - start > LINE_CAP) { fail("returned an oversized response"); return; }
      buffer = Buffer.concat([buffer, bytes.subarray(start)]);
    });
    if (spawn === nativeSpawn) await new Promise<void>((resolve, reject) => { child!.once("spawn", resolve); child!.once("error", reject); });
  } catch {
    fail("could not start");
    await stop();
    throw failure("could not start");
  }
  function rpc<T = unknown>(method: string, params: unknown, timeoutMs = RPC_TIMEOUT_MS): Promise<T> {
    if (fatal) return Promise.reject(fatal);
    if (closing && method !== "close") return Promise.reject(failure("is closed"));
    const id = nextId++;
    let line;
    try { line = JSON.stringify({ id, method, params }); } catch { return Promise.reject(failure("request is invalid")); }
    if (Buffer.byteLength(line) > LINE_CAP) return Promise.reject(failure("request is too large"));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => fail("request timed out"), timeoutMs);
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      try { child!.stdin!.write(`${line}\n`); } catch { fail("input closed"); }
    });
  }
  return {
    launch: () => rpc("launch", {}),
    async startFlow(params: { baseUrl: string; dir: string; bypass?: BrowserBypass | null }) {
      if (!record(params) || typeof params.dir !== "string" || !inside(resolve(cwd), resolve(params.dir))) throw failure("recording directory is invalid");
      const result = await rpc("startFlow", params);
      flowDir = resolve(params.dir);
      return result;
    },
    signIn: (params: { signIn: SignInConfig; user: TestUser }) => rpc("signIn", params),
    readPage: () => rpc<PageState>("readPage", {}),
    perform: (params: { action: FlowAction; baseUrl: string }) => rpc<string>("perform", params),
    async finishFlow() {
      const result = await rpc<BrowserRecording>("finishFlow", {});
      try {
        if (!flowDir || !exact(result, ["videoPath", "screenshotPath", "consoleErrors", "networkFailures"]) ||
            !validEvidence(result.consoleErrors, validConsole) || !validEvidence(result.networkFailures, validNetwork)) {
          throw failure("recording paths are invalid");
        }
        const root = await realpath(flowDir);
        if (!inside(await realpath(cwd), root)) throw failure("recording paths are invalid");
        for (const key of ["videoPath", "screenshotPath"] as const) {
          if (result[key] === null) continue;
          if (typeof result[key] !== "string" || !isAbsolute(result[key]) || !inside(flowDir, resolve(result[key])) || !inside(root, await realpath(result[key]))) throw failure("recording paths are invalid");
        }
      } catch {
        fail("recording paths are invalid");
        throw fatal;
      }
      flowDir = undefined;
      return result;
    },
    close() {
      if (!closing) closing = (async () => {
        try { if (!fatal) await rpc("close", {}, CLOSE_TIMEOUT_MS); }
        catch { /* Close is best effort and always removes this container. */ }
        finally { fatal ??= failure("is closed"); rejectPending(fatal); await stop(); }
      })();
      return closing;
    },
  };
}
