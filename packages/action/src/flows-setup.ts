import type { SetupDefinition, SetupStep, Setups, Flow } from "./flows-spec.ts";
import type { Exec, ExecOptions, ExecResult } from "./child-sandbox.ts";
import { spawn } from "node:child_process";
import { childEnv } from "./child-env.ts";
import { setupProblems } from "./flows-spec.ts";

export const SETUP_TIMEOUT_MS = 120_000;
const OUTPUT_CAP = 1024 * 1024;

/** Setup steps change data, so they run only when the caller says the database is thrown away after the job. */
export function setupAllowed(env: NodeJS.ProcessEnv, flag = false) {
  return flag === true || env?.FLOWS_ALLOW_SETUP === "true";
}

/** The npm arguments for one step: its script, then each declared parameter as --name=value in name order. */
export function setupArgs(definition: Pick<SetupDefinition, "script" | "params"> & Partial<Pick<SetupDefinition, "about">>, values: Record<string, string> = {}) {
  const args = ["run", "--silent", definition.script];
  const names = Object.keys(definition.params ?? {}).sort();
  if (names.length) args.push("--", ...names.map((name) => `--${name}=${values[name]}`));
  return args;
}

/** Runs a command with no shell and exactly the given environment. Never rejects on a non-zero exit. */
export function execCommand(file: string, args: string[], { cwd, env, timeoutMs, killGroup = false }: ExecOptions): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    const out = { stdout: "", stderr: "" };
    let timedOut = false;
    let child;
    try {
      child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      resolve({ code: null, signal: null, timedOut: false, stdout: "", stderr: String((error as Error | null)?.message ?? error) });
      return;
    }
    const collect = (key: "stdout" | "stderr") => (chunk: Buffer) => {
      if (out[key].length < OUTPUT_CAP) out[key] += chunk.toString("utf8").slice(0, OUTPUT_CAP - out[key].length);
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }, timeoutMs);
    if (killGroup) child.on("exit", () => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
    child.on("error", (error) => out.stderr += `${error.message}\n`);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, ...out });
    });
  });
}

/**
 * Runs a flow's setup steps in order. Every step is checked again against the file's list and the checkout's
 * package.json before any runs. Repository output never reaches the coordinator log or the reason.
 */
export async function runSetups({ steps, setups, scripts, env, names = [], allowed, cwd, exec = execCommand, timeoutMs = SETUP_TIMEOUT_MS, log = () => {} }: { steps: SetupStep[]; setups: Setups; scripts: Record<string, unknown>; env: NodeJS.ProcessEnv; names?: string[]; allowed: boolean; cwd: string; exec?: Exec; timeoutMs?: number; log?: (message: string) => void }) {
  if (!allowed) return { ok: false, reason: "setup steps run only on the runner's throwaway database, and this run does not allow them" };
  const problems = setupProblems(steps, setups, "setup");
  if (problems.length) return { ok: false, reason: problems.join("; ") };
  for (const { step } of steps) {
    const script = setups[step]!.script;
    if (!Object.hasOwn(scripts ?? {}, script)) return { ok: false, reason: `setup step "${step}" names npm script "${script}", which package.json does not have` };
  }
  const childEnvironment = childEnv(env, names);
  for (const { step, with: values } of steps) {
    log(`flows: setup ${step}: started`);
    const result = await exec("npm", setupArgs(setups[step]!, values), { cwd, env: childEnvironment, timeoutMs });
    if (result.timedOut) {
      log(`flows: setup ${step}: timed out after ${Math.round(timeoutMs / 1000)} s`);
      return { ok: false, reason: `setup step "${step}" did not finish within ${Math.round(timeoutMs / 1000)} s` };
    }
    const status = result.code ?? result.signal ?? "unknown";
    log(`flows: setup ${step}: exited with status ${status}`);
    if (result.code !== 0) return { ok: false, reason: `setup step "${step}" failed (exit ${status})` };
  }
  return { ok: true, reason: "" };
}

/** Flows without setup first, then the flows with setup, each group in planned order. */
export function orderFlows<T extends Pick<Flow, "setup">>(flows: T[]) {
  return [...flows.filter((f) => !f.setup?.length), ...flows.filter((f) => f.setup?.length)];
}
