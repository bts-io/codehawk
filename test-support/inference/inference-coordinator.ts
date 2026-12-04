import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { readlinkSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { createSandboxRunner, type ExecResult } from "../../packages/action/src/child-sandbox.ts";
import { childEnv } from "../../packages/action/src/child-env.ts";
import { startApplication } from "../../packages/action/src/flows.ts";
import { runSetups } from "../../packages/action/src/flows-setup.ts";

const [cwd, image] = process.argv.slice(2) as [string, string];
const probeTimeoutMs = 15_000;
const pid = String(process.pid);
const namespace = readlinkSync("/proc/self/ns/pid");
const clean = { ...childEnv(process.env), NPM_CONFIG_OFFLINE: "true", NPM_CONFIG_UPDATE_NOTIFIER: "false" };
// Check the local digest before Docker run can attempt a pull. No daemon or provider requests leave the host.
await promisify(execFile)("docker", ["image", "inspect", image, "--format", "{{.Id}}"], { env: clean, timeout: probeTimeoutMs });
const { stdout: controlOutput } = await promisify(execFile)(process.execPath, ["inference-probe.mjs", "control", pid, namespace], { cwd, env: clean, timeout: probeTimeoutMs });
const control = JSON.parse(controlOutput);
const controlReadable = control.samePidNamespace && control.credentialReadable && !control.ownCredential;
const probes = [];
const sandboxExec = createSandboxRunner({ image });
const scripts = {
  install: `node inference-probe.mjs installation ${pid} '${namespace}'`,
  setup: `node inference-probe.mjs setup ${pid} '${namespace}'`,
};
writeFileSync(`${cwd}/package.json`, JSON.stringify({ scripts }));
function readProbe(kind: string, result: ExecResult) {
  assert.equal(result.timedOut, false, `${kind} probe timed out after ${probeTimeoutMs} ms`);
  assert.equal(result.code, 0, `${kind} probe failed (${result.signal ?? "no signal"}): ${result.stderr.trim()}`);
  return JSON.parse(result.stdout.trim());
}

const options = { cwd, env: clean, timeoutMs: probeTimeoutMs, killGroup: true };
const installed = await sandboxExec("npm", ["run", "--silent", "install"], options);
probes.push(readProbe("installation", installed));

let resolveProbe: (value: unknown) => void;
const applicationProbe = new Promise((resolve) => { resolveProbe = resolve; });
let timer: ReturnType<typeof setTimeout> | undefined;
const application = await startApplication({ image, cwd, env: process.env, names: [],
  args: ["node", "inference-probe.mjs", "application", pid, namespace],
  spawn: (file, args, opts) => {
    const child = spawn(file, args, opts);
    let text = "";
    child.stdout!.on("data", (chunk) => { text += chunk.toString(); if (text.includes("\n")) resolveProbe!(JSON.parse(text.trim())); });
    return child;
  },
});
try {
  probes.push(await Promise.race([applicationProbe, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Application probe did not answer")), probeTimeoutMs); })]));
} finally { clearTimeout(timer); await application.close(); }

const setupLog: string[] = [];
let setupResult;
const setup = await runSetups({ steps: [{ step: "probe", with: {} }], setups: { probe: { script: "setup", about: "Probe isolation" } }, scripts,
  cwd, env: { ...process.env, NPM_CONFIG_OFFLINE: "true", NPM_CONFIG_UPDATE_NOTIFIER: "false" },
  names: ["NPM_CONFIG_OFFLINE", "NPM_CONFIG_UPDATE_NOTIFIER"], allowed: true, timeoutMs: probeTimeoutMs,
  exec: async (...args) => setupResult = await sandboxExec(...args), log: (line) => setupLog.push(line),
});
assert.ok(setup.ok, setup.reason);
assert.deepEqual(setupLog, ["flows: setup probe: started", "flows: setup probe: exited with status 0"]);
probes.push(readProbe("setup", setupResult!));
for (const kind of ["test", "module"]) {
  const result = await sandboxExec("node", ["inference-probe.mjs", kind, pid, namespace], options);
  probes.push(readProbe(kind, result));
}
process.stdout.write(JSON.stringify({ controlReadable, probes }));
