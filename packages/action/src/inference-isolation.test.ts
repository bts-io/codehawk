
import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { childEnv, ChildEnvError } from "./child-env.ts";
import { env } from "../../../test/fixtures/inference.ts";

const pinnedImage = "public.ecr.aws/docker/library/node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530";

const aliases = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GOOGLE_API_KEY", "GEMINI_API_KEY", "AZURE_OPENAI_API_KEY"];
for (const name of [...Object.keys(env), ...aliases]) test(`repository children cannot request ${name}`, () => {
  assert.throws(() => childEnv({ [name]: "fixture-private" }, [name]), ChildEnvError);
});

test("default child environment strips every credential and keeps only named application values", () => {
  const parent = { ...env, ...Object.fromEntries(aliases.map((n) => [n, "fixture-private"])), PATH: "/bin", HOME: "/home/runner", CI: "true", DATABASE_URL: "fixture-database" };
  assert.deepEqual(childEnv(parent, ["DATABASE_URL"]), { PATH: "/bin", HOME: "/home/runner", CI: "true", DATABASE_URL: "fixture-database" });
});

test("sandbox command isolates repository execution from the coordinator and its secrets", async () => {
  const { sandboxCommand } = await import("./child-sandbox.ts");
  const command = sandboxCommand({ image: `example/test@sha256:${"a".repeat(64)}`, cwd: "/workspace/app", env: { ...env, PATH: "/bin", HOME: "/home/runner", DATABASE_URL: "fixture-db" }, names: ["DATABASE_URL"], args: ["node", "test.mjs"] });
  assert.equal(command.file, "docker");
  assert.ok(command.args.includes("--cap-drop=ALL")); assert.ok(command.args.includes("--security-opt=no-new-privileges"));
  assert.match(command.args[command.args.indexOf("--user") + 1]!, /^\d+:\d+$/);
  assert.ok(command.args.includes("/workspace/app:/workspace/app"));
  assert.ok(command.args.includes("HOME=/tmp"));
  assert.deepEqual(command.env, { PATH: "/bin", HOME: "/home/runner", DATABASE_URL: "fixture-db" });
  const args = command.args.join(" ");
  assert.doesNotMatch(args, /--pid[= ]host|--privileged|docker\.sock|--env-file|\/home\/runner:/);
  for (const value of Object.values(env)) assert.ok(!JSON.stringify(command).includes(value));
  for (const name of Object.keys(env)) assert.ok(!JSON.stringify(command).includes(name));
});

test("sandbox rejects attempts to pass credential names or unpinned fix images", async () => {
  const { sandboxCommand } = await import("./child-sandbox.ts");
  const base = { image: `example/test@sha256:${"a".repeat(64)}`, cwd: "/workspace/app", env, names: [], args: ["node", "test.mjs"] };
  assert.throws(() => sandboxCommand({ ...base, names: ["CODEHAWK_CREDENTIAL_1"] }), ChildEnvError);
  assert.throws(() => sandboxCommand({ ...base, image: "example/test:latest" }), /image|digest/i);
});

test("sandbox executor receives only docker with bounded process-group cleanup and a clean environment", async () => {
  const { runSandbox } = await import("./child-sandbox.ts");
  const seen: Parameters<import("./child-sandbox.ts").Exec>[] = [];
  const expected = { code: 0, signal: null, timedOut: false, stdout: "ok", stderr: "" };
  const result = await runSandbox({ image: `example/test@sha256:${"a".repeat(64)}`, cwd: "/workspace/app", env: { ...env, PATH: "/bin" },
    names: [], args: ["node", "test.mjs"], timeoutMs: 1234, exec: async (...args) => { seen.push(args); return expected; } });
  assert.deepEqual(result, expected); assert.equal(seen.length, 1); assert.equal(seen[0]![0], "docker");
  assert.equal(seen[0]![2].timeoutMs, 1234); assert.equal(seen[0]![2].killGroup, true);
  assert.deepEqual(seen[0]![2].env, { PATH: "/bin" });
});

test("a timed-out sandbox removes only its own named container, without exposing credentials", async () => {
  const { runSandbox } = await import("./child-sandbox.ts");
  const seen: {file: string; args: string[]; options: import("./child-sandbox.ts").ExecOptions}[] = [];
  const result = await runSandbox({ image: `example/test@sha256:${"a".repeat(64)}`, cwd: "/workspace/app", env: { ...env, PATH: "/bin" }, names: [], args: ["node", "test.mjs"], timeoutMs: 50,
    exec: async (file, args, options) => { seen.push({ file, args, options }); return { code: null, signal: "SIGKILL", timedOut: seen.length === 1, stdout: "", stderr: "" }; } });
  assert.equal(result.timedOut, true); assert.equal(seen.length, 2);
  const index = seen[0]!.args.indexOf("--name"); assert.ok(index >= 0);
  const name = seen[0]!.args[index + 1]; assert.match(name!, /^codehawk-worker-[a-f0-9-]+$/);
  assert.equal(seen[1]!.file, "docker"); assert.deepEqual(seen[1]!.args, ["rm", "--force", name]);
  assert.equal(seen[1]!.options.timeoutMs, 10000);
  assert.doesNotMatch(JSON.stringify(seen), /fixture-slot-|CREDENTIAL_/);
});

test("browser worker launch receives neither inference env nor a credential-bearing RPC request", { timeout: 2000 }, async () => {
  const { startBrowserWorker } = await import("./flows-browser.ts");
  const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(signal?: string): boolean; pid?: number };
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { child.emit("exit", 0); return true; };
  const requests: unknown[] = []; let launched;
  child.stdin.on("data", (chunk: { toString: () => string; }) => {
    for (const line of chunk.toString().trim().split("\n")) {
      const request = JSON.parse(line); requests.push(request);
      child.stdout.write(`${JSON.stringify({ id: request.id, result: request.method === "readPage" ? { url: "http://app.test", title: "App", snapshot: "page" } : {} })}\n`);
    }
  });
  const worker = await startBrowserWorker({ image: "mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27", cwd: "/workspace/app", botPath: "/workspace/hawk", env: { ...env, PATH: "/bin", GITHUB_TOKEN: "fixture-app", CODEHAWK_S3_SECRET_ACCESS_KEY: "fixture-storage" }, names: [],
    spawn: (file, args, options) => { launched = { file, args, options }; return child; },
    exec: async () => ({ code: 0, signal: null, timedOut: false, stdout: "", stderr: "" }) });
  try {
    await worker.launch();
    assert.deepEqual(await worker.readPage(), { url: "http://app.test", title: "App", snapshot: "page" });
    assert.equal(launched!.file, "docker"); assert.deepEqual(launched!.options.env, { PATH: "/bin" });
    assert.ok(launched!.args.includes("/workspace/hawk:/codehawk:ro"));
    assert.doesNotMatch(JSON.stringify({ launched, requests }), /fixture-slot-|fixture-config|fixture-app|fixture-storage|CREDENTIAL_|INFERENCE/);
  } finally { await worker.close(); }
});

test("trusted flow parent never loads Playwright from repository node_modules or launches a local browser", () => {
  const text = readFileSync(new URL("./flows.ts", import.meta.url), "utf8");
  assert.match(text, /startBrowserWorker/);
  assert.doesNotMatch(text, /createRequire|require\.resolve\("@playwright\/test"\)|chromium\.launch\(/);
});

test("browser-flow git subprocesses use an explicit stripped environment", () => {
  const text = readFileSync(new URL("./flows.ts", import.meta.url), "utf8");
  const git = text.slice(text.indexOf("export function gitFiles"), text.indexOf("export async function upsertComment"));
  assert.match(git, /env:\s*childEnv\(/);
});

for (const file of ["./fix-issues.mjs", "./flows.mjs"]) test(`${file} supplies a sandbox-backed command runner at the live entrypoint`, () => {
  const text = readFileSync(new URL(file.replace(/\.mjs$/, ".ts"), import.meta.url), "utf8");
  const main = text.slice(text.indexOf("export async function main"));
  const runner = /(?:const|let)\s+(\w+)\s*=\s*createSandboxRunner\s*\(/.exec(main)!;
  assert.ok(runner, "The live entrypoint must construct the trusted sandbox runner");
  assert.doesNotMatch(main, /exec:\s*execCommand\b/);
  assert.match(main, new RegExp(`exec:\\s*${runner[1]}\\b`));
  assert.match(main, file === "./fix-issues.mjs" ? /CODEHAWK_TEST_IMAGE/ : /botPath/);
});

test("sandbox-backed runner retains the existing command signature without changing injected unit seams", async () => {
  const { createSandboxRunner } = await import("./child-sandbox.ts");
  const seen: {file: string; args: string[]; options: import("./child-sandbox.ts").ExecOptions}[] = [];
  const expected = { code: 3, signal: null, timedOut: false, stdout: "failed test", stderr: "" };
  const sandboxExec = createSandboxRunner({ image: pinnedImage, exec: async (file, args, options) => { seen.push({ file, args, options }); return expected; } });
  const result = await sandboxExec("npm", ["run", "--silent", "test", "--", "sample.test.mjs"], {
    cwd: "/workspace/app", env: { PATH: "/bin", HOME: "/home/runner", DATABASE_URL: "fixture-db" }, timeoutMs: 5432, killGroup: true,
  });
  assert.deepEqual(result, expected); assert.equal(seen.length, 1);
  assert.equal(seen[0]!.file, "docker");
  assert.deepEqual(seen[0]!.args.slice(seen[0]!.args.indexOf(pinnedImage) + 1), ["npm", "run", "--silent", "test", "--", "sample.test.mjs"]);
  assert.ok(seen[0]!.args.includes("/workspace/app:/workspace/app"));
  assert.ok(seen[0]!.args.includes("DATABASE_URL"));
  assert.equal(seen[0]!.options.timeoutMs, 5432); assert.equal(seen[0]!.options.killGroup, true);
  assert.deepEqual(seen[0]!.options.env, { PATH: "/bin", HOME: "/home/runner", DATABASE_URL: "fixture-db" });
  assert.throws(() => createSandboxRunner({ image: "example/test:latest" }), /image|digest/i);
});

test("application inputs require a trusted digest image and JSON argv, with no host fallback", async () => {
  const { applicationConfig } = await import("./flows.ts");
  assert.equal(typeof applicationConfig, "function", "Missing trusted application input validator");
  const trusted = {
    CODEHAWK_APPLICATION_IMAGE: pinnedImage,
    CODEHAWK_APPLICATION_COMMAND: '["node","server.mjs","--port=3000"]',
    FLOWS_APPLICATION_ENV: "DATABASE_URL, FEATURE_FLAG",
  };
  assert.deepEqual(applicationConfig(trusted), { image: pinnedImage, args: ["node", "server.mjs", "--port=3000"], names: ["DATABASE_URL", "FEATURE_FLAG"] });
  for (const over of [
    { CODEHAWK_APPLICATION_IMAGE: undefined }, { CODEHAWK_APPLICATION_IMAGE: "example/app:latest" },
    { CODEHAWK_APPLICATION_COMMAND: undefined }, { CODEHAWK_APPLICATION_COMMAND: "npm start" },
    { CODEHAWK_APPLICATION_COMMAND: "[]" }, { CODEHAWK_APPLICATION_COMMAND: '["node",1]' },
    { CODEHAWK_APPLICATION_COMMAND: '[""]' }, { CODEHAWK_APPLICATION_COMMAND: '["node","\\u0000"]' },
    { CODEHAWK_APPLICATION_COMMAND: JSON.stringify(Array(65).fill("arg")) },
    { CODEHAWK_APPLICATION_COMMAND: JSON.stringify(["x".repeat(8193)]) },
    { FLOWS_APPLICATION_ENV: "CODEHAWK_CREDENTIAL_1" }, { FLOWS_APPLICATION_ENV: "OPENAI_API_KEY" },
  ]) assert.throws(() => applicationConfig({ ...trusted, ...over }));
  assert.throws(() => applicationConfig({ FLOWS_BASE_URL: "http://localhost:3000" }));
});

test("flow entrypoint validates application isolation before reading repository files", () => {
  const text = readFileSync(new URL("./flows.ts", import.meta.url), "utf8");
  const main = text.slice(text.indexOf("export async function main"));
  const validation = main.search(/applicationConfig\s*\(\s*env\s*\)/);
  assert.ok(validation >= 0, "Application isolation inputs must be validated at the live entrypoint");
  assert.ok(validation < main.search(/\breadFile\s*\(/), "Application isolation must be validated before repository input is read");
});

test("live flows starts its managed application container and retains cleanup around browser work", () => {
  const text = readFileSync(new URL("./flows.ts", import.meta.url), "utf8");
  const main = text.slice(text.indexOf("export async function main"));
  assert.match(main, /applicationConfig\s*\(\s*env\s*\)/);
  assert.match(main, /(?:const|let)\s+(\w+)\s*=\s*await\s+startApplication\s*\(/);
  const [, application] = /(?:const|let)\s+(\w+)\s*=\s*await\s+startApplication\s*\(/.exec(main)!;
  assert.match(main, new RegExp(`await\\s+${application}\\.close\\s*\\(`));
  assert.ok(main.search(/startBrowserWorker\s*\(/) > main.search(/startApplication\s*\(/));
  assert.match(main, /finally/);
});

test("fix entrypoint requires its digest-pinned test image before repository or provider work", async () => {
  const { main } = await import("./fix-issues.ts");
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("Unexpected network access"); };
  try {
    for (const image of [undefined, "example/test:latest"]) {
      await assert.rejects(main(["fix"], { GITHUB_REPOSITORY: "example/repository", GITHUB_TOKEN: "fixture-app-token",
        CODEHAWK_TEST_IMAGE: image }), /test.image|TEST_IMAGE|digest/i);
    }
    assert.equal(requests, 0);
  } finally { globalThis.fetch = originalFetch; }
});

// Forgejo CI sets CODEHAWK_SKIP_DOCKER_ISOLATION=1 because its runners have no Docker daemon. GitHub CI always runs this test.
test("repository installation, app, setup, tests and modules cannot read a synthetic coordinator through proc", { timeout: 130_000, skip: process.env.CODEHAWK_SKIP_DOCKER_ISOLATION === "1" }, async () => {
  // Import first so the pre-implementation failure is the missing feature, not fixture setup or Docker access.
  const api = await import("./child-sandbox.ts");
  const flows = await import("./flows.ts");
  assert.equal(typeof api.createSandboxRunner, "function"); assert.equal(typeof flows.startApplication, "function");
  const root = tmpdir();
  mkdirSync(root, { recursive: true });
  const cwd = mkdtempSync(`${root}/boundary-`);
  try {
    for (const name of ["inference-probe.mjs", "inference-probe-module.mjs"]) copyFileSync(new URL(`../../../test-support/inference/${name}`, import.meta.url), `${cwd}/${name}`);
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../../../test-support/inference/inference-coordinator.ts", import.meta.url)), cwd, pinnedImage], {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: cwd, CI: "true", ...env,
        GITHUB_TOKEN: "fixture-app-token", CODEHAWK_S3_SECRET_ACCESS_KEY: "fixture-storage-token" },
      timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 65536,
    });
    const report = JSON.parse(stdout);
    assert.equal(report.controlReadable, true, "The same-user control must expose the synthetic credential before isolation");
    assert.deepEqual(report.probes.map((p: {kind: string}) => p.kind), ["installation", "application", "setup", "test", "module"]);
    for (const probe of report.probes) {
      assert.equal(probe.samePidNamespace, false, `${probe.kind} shares the coordinator PID namespace`);
      assert.equal(probe.credentialReadable, false, `${probe.kind} can read coordinator credentials`);
      assert.equal(probe.ownCredential, false, `${probe.kind} received a coordinator credential`);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("browser RPC refuses arbitrary methods before loading repository code", async () => {
  const { serveBrowserWorker } = await import("./flows-browser-worker.ts");
  const input = new PassThrough(); const output = new PassThrough(); let text = ""; let loads = 0;
  output.on("data", (c) => text += c.toString());
  const serving = serveBrowserWorker({ input, output, loadPlaywright: async () => { loads++; throw new Error("must not load"); } });
  input.end(`${JSON.stringify({ id: 1, method: "eval", params: { code: "process.env" } })}\n`);
  await serving;
  const out = JSON.parse(text.trim());
  assert.equal(out.id, 1); assert.equal(out.error.code, "INVALID_REQUEST"); assert.equal(loads, 0);
});

test("browser RPC refuses extra request fields and oversized records", async () => {
  const { serveBrowserWorker } = await import("./flows-browser-worker.ts");
  for (const line of [JSON.stringify({ id: 1, method: "launch", params: {}, credential: "fixture-private" }), "x".repeat(1024 * 1024 + 1)]) {
    const input = new PassThrough(); const output = new PassThrough(); let text = "";
    output.on("data", (c) => text += c.toString());
    const serving = serveBrowserWorker({ input, output, loadPlaywright: async () => { throw new Error("must not load"); } });
    input.end(`${line}\n`); await serving;
    assert.equal(JSON.parse(text.trim()).error.code, "INVALID_REQUEST");
  }
});
