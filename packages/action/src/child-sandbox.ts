import type { EventEmitter } from "node:events";
export interface ExecResult { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }
export interface ExecOptions { cwd?: string | undefined; env?: NodeJS.ProcessEnv | undefined; timeoutMs?: number | undefined; killGroup?: boolean }
export type Exec = (file: string, args: string[], options: ExecOptions) => Promise<ExecResult>;
export interface SandboxOptions { image: string | undefined; cwd: string; env?: NodeJS.ProcessEnv | undefined; names?: string[]; args: unknown; botPath?: string | undefined; network?: string }
export interface SandboxCommand { file: string; args: string[]; env: NodeJS.ProcessEnv }
export interface SandboxChild { on: EventEmitter["on"]; once: EventEmitter["once"]; kill(signal?: NodeJS.Signals): unknown; pid?: number | undefined; stdout?: Readable | null; stderr?: Readable | null }
export type SandboxSpawn = (file: string, args: string[], options: SpawnOptions) => SandboxChild;
import { spawn as nativeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { childEnv } from "./child-env.ts";
import { execCommand, SETUP_TIMEOUT_MS } from "./flows-setup.ts";
import type { SpawnOptions } from "node:child_process";
import type { Readable } from "node:stream";


const IMAGE = /^[A-Za-z0-9][A-Za-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
const PLAYWRIGHT_IMAGE = "mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27";
const CONTAINER_NAME = /^codehawk-worker-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const CLEANUP_MS = 10_000;
const LOG_CHUNKS = 2000;
const LOG_BYTES = 1024 * 1024;

function utf8Suffix(text: string, limit: number) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let start = bytes.length - limit;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

function checkImage(image: unknown, botPath?: string) {
  if (typeof image !== "string" || !(IMAGE.test(image) || (botPath && image === PLAYWRIGHT_IMAGE))) {
    throw new Error("image must have a trusted sha256 digest");
  }
  return image;
}

function checkPath(path: string, field: string) {
  if (typeof path !== "string" || !isAbsolute(path) || /[:\x00-\x1f\x7f]/.test(path) || normalize(path) !== path || path === "/") {
    throw new Error(`${field} must be an absolute directory path`);
  }
  return path;
}

function checkArgs(args: unknown, application = false): string[] {
  if (!Array.isArray(args) || !args.length || typeof args[0] !== "string" || !args[0].length ||
      args.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
      (application && (args.length > 64 || args.some((arg) => !arg.length || arg.length > 8192)))) {
    throw new Error(application ? "application command must be an argv array of 1 to 64 nonempty strings" : "args must be an argv array");
  }
  return [...args] as string[];
}

/** Only the checkout and the optional trusted worker source cross the container boundary. */
export function sandboxCommand({ image, cwd, env = process.env, names = [], args, botPath, network = "host" }: SandboxOptions) {
  checkImage(image, botPath);
  checkPath(cwd, "cwd");
  if (botPath !== undefined) checkPath(botPath, "botPath");
  if (network !== "host") throw new Error("network must be host");
  const commandArgs = checkArgs(args);
  const clean = childEnv(env, names);
  const uid = process.getuid!();
  const gid = process.getgid!();
  const dockerArgs = [
    "run", "--rm", "--init", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--network", "host", "--user", `${uid}:${gid}`, "--name", `codehawk-worker-${randomUUID()}`,
    "-v", `${cwd}:${cwd}`, "-w", cwd,
  ];
  if (botPath) dockerArgs.push("-v", `${botPath}:/codehawk:ro`);
  for (const name of Object.keys(clean)) if (name !== "HOME") dockerArgs.push("-e", name);
  dockerArgs.push("-e", "HOME=/tmp", image as string, ...commandArgs);
  return { file: "docker", args: dockerArgs, env: clean };
}

export async function stopSandbox(command: SandboxCommand, { exec = execCommand as Exec }: { exec?: Exec | undefined } = {}) {
  const position = command?.args?.indexOf("--name") ?? -1;
  const name = position >= 0 ? command.args[position + 1] : undefined;
  if (command?.file !== "docker" || command.args?.[0] !== "run" || !CONTAINER_NAME.test(name ?? "")) throw new Error("sandbox cleanup requires its generated container name");
  const env = childEnv(command.env, Object.keys(command.env));
  return exec("docker", ["rm", "--force", name!], { env, timeoutMs: CLEANUP_MS, killGroup: true });
}

export async function runSandbox({ exec = execCommand as Exec, timeoutMs = SETUP_TIMEOUT_MS, ...options }: SandboxOptions & { exec?: Exec | undefined; timeoutMs?: number | undefined }) {
  const command = sandboxCommand(options);
  let result;
  try {
    result = await exec(command.file, command.args, { cwd: options.cwd, env: command.env, timeoutMs, killGroup: true });
    return result;
  } finally {
    if (!result || result.timedOut || result.signal || result.code === null) {
      await stopSandbox(command, { exec }).catch(() => {});
    }
  }
}

/** The injected command seam stays the same, while its live implementation runs only Docker. */
export function createSandboxRunner({ image, botPath, exec }: { image: string | undefined; botPath?: string | undefined; exec?: Exec | undefined }) {
  checkImage(image, botPath);
  if (botPath !== undefined) checkPath(botPath, "botPath");
  return (file: string, args: string[], options: ExecOptions) => runSandbox({
    image, botPath, exec, args: [file, ...args], cwd: options.cwd!, env: options.env,
    names: Object.keys(options.env!), timeoutMs: options.timeoutMs,
  });
}

/** The consumer exports this validator without reading application settings from repository files. */
export function applicationConfig(env: NodeJS.ProcessEnv) {
  const image = env.CODEHAWK_APPLICATION_IMAGE;
  try { checkImage(image); } catch { throw new Error("CODEHAWK_APPLICATION_IMAGE must have a trusted sha256 digest"); }
  let args;
  try { args = checkArgs(JSON.parse(env.CODEHAWK_APPLICATION_COMMAND!), true); }
  catch { throw new Error("CODEHAWK_APPLICATION_COMMAND must be a JSON argv array"); }
  const rawNames = env.FLOWS_APPLICATION_ENV ?? "";
  if (typeof rawNames !== "string") throw new Error("FLOWS_APPLICATION_ENV must be a list of environment names");
  const names = rawNames.split(/[\s,]+/).filter(Boolean);
  try { childEnv(env, names); } catch { throw new Error("FLOWS_APPLICATION_ENV contains an invalid or reserved name"); }
  return { image, args, names };
}

export async function startApplication({ image, args, cwd, env, names = [], spawn = nativeSpawn, exec }: SandboxOptions & { spawn?: SandboxSpawn; exec?: Exec | undefined }) {
  // Application images never get the browser worker's maintained-tag exception.
  checkImage(image);
  const command = sandboxCommand({ image, args: checkArgs(args, true), cwd, env, names });
  let child: SandboxChild | undefined;
  let cleanup: Promise<void> | undefined;
  let sequence = 0;
  let logBytes = 0;
  const logs: { sequence: number; stream: string; text: string; bytes: number }[] = [];
  const appendLog = (stream: string, value: string | Uint8Array) => {
    const text = utf8Suffix(typeof value === "string" ? value : Buffer.from(value).toString("utf8"), LOG_BYTES);
    const bytes = Buffer.byteLength(text, "utf8");
    const entry = { sequence: ++sequence, stream, text, bytes };
    logs.push(entry);
    logBytes += bytes;
    while (logs.length > LOG_CHUNKS || logBytes > LOG_BYTES) logBytes -= logs.shift()!.bytes;
  };
  const markLogs = () => sequence;
  const logsSince = (mark: number) => {
    if (!Number.isSafeInteger(mark) || mark < 0) throw new Error("application log mark must be a nonnegative safe integer");
    return logs.filter((entry) => entry.sequence > mark).map(({ stream, text }) => ({ stream, text }));
  };
  const close = () => cleanup ??= (async () => {
    try { await stopSandbox(command, { exec }); }
    catch { /* A failed Docker client must not expose its output. */ }
    finally {
      if (child?.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      } else child?.kill("SIGKILL");
    }
  })();
  try {
    child = spawn(command.file, command.args, { cwd, env: command.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    child.on("error", () => { void close(); });
    child.on("exit", () => { void close(); });
    child.stdout?.on("error", () => { void close(); });
    child.stderr?.on("error", () => { void close(); });
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => appendLog("stdout", chunk));
    child.stderr?.on("data", (chunk) => appendLog("stderr", chunk));
    child.stdout?.resume();
    child.stderr?.resume();
    await new Promise<void>((resolve, reject) => {
      child!.once("spawn", resolve);
      child!.once("error", reject);
      // Trusted test executors may return an event emitter instead of a native child.
      if (spawn !== nativeSpawn && !child!.pid) setImmediate(resolve);
    });
    return { close, markLogs, logsSince };
  } catch {
    await close();
    const error = new Error("application container could not start");
    Object.defineProperty(error, "applicationLogs", { value: logsSince(0) });
    throw error;
  }
}
