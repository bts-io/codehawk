import type { GitHub } from "./github.ts";
import type { ReadinessOptions } from "./browser-types.ts";
import { defang } from "./github.ts";
import { cell, COMMENT_MARKER } from "./flows-comment.ts";

export type FlowsTarget = "container" | "preview";
export interface PreviewBypass { kind: "vercel" | "cloudflare-access"; headers: Record<string, string> }
export interface PreviewConfig { environments: string[]; hosts: string[]; creators: string[]; label: string; bypass: PreviewBypass | null; deploymentId: number | null; waitSeconds: number }
export interface BrowserBypass { origin: string; headers: Record<string, string> }
export type PreviewPull = { kind: "run"; number: number } | { kind: "fork"; number: number } | { kind: "skip"; reason: string };
export type PreviewLookup =
  | { kind: "ready"; origin: string; environment: string; deploymentId: number }
  | { kind: "missing"; waitedSeconds?: number; failedStep?: string }
  | { kind: "pending"; environment: string }
  | { kind: "failed"; state: string; environment: string }
  | { kind: "refused"; environment: string; reason: string }
  | { kind: "skip"; reason: string };
export const PREVIEW_READY = { timeoutMs: 120_000, attempts: 120, requestTimeoutMs: 10_000, intervalMs: 1000 };
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const list = (value: string | undefined) => (value ?? "").split(/[\s,]+/).filter(Boolean);

export function flowsTarget(env: NodeJS.ProcessEnv): FlowsTarget {
  const value = env.FLOWS_TARGET || "container";
  if (value !== "container" && value !== "preview") throw new Error('FLOWS_TARGET must be "container" or "preview"');
  return value;
}

export function previewConfig(env: NodeJS.ProcessEnv): PreviewConfig {
  if (env.CODEHAWK_APPLICATION_IMAGE || env.CODEHAWK_APPLICATION_COMMAND) throw new Error("CODEHAWK_APPLICATION_IMAGE and CODEHAWK_APPLICATION_COMMAND are not used with FLOWS_TARGET preview");
  const environments = list(env.FLOWS_PREVIEW_ENVIRONMENTS);
  const rawHosts = list(env.FLOWS_PREVIEW_HOSTS);
  const creators = list(env.FLOWS_PREVIEW_CREATORS);
  if (!environments.length) throw new Error("FLOWS_PREVIEW_ENVIRONMENTS must list at least one environment name pattern");
  if (!rawHosts.length) throw new Error("FLOWS_PREVIEW_HOSTS must list at least one host such as *.vercel.app");
  for (const host of rawHosts) {
    if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host.toLowerCase()) || /^[\d.]+$/.test(host.replace(/^\*\./, ""))) {
      throw new Error(`FLOWS_PREVIEW_HOSTS entry ${host} is not a hostname or *.suffix with at least two labels`);
    }
  }
  if (!creators.length) throw new Error("FLOWS_PREVIEW_CREATORS must list at least one deployment creator login");
  const kind = env.FLOWS_PREVIEW_BYPASS || "none";
  const secret = env.CODEHAWK_PREVIEW_BYPASS_SECRET;
  const id = env.CODEHAWK_PREVIEW_BYPASS_CLIENT_ID;
  if (!["none", "vercel", "cloudflare-access"].includes(kind)) throw new Error('FLOWS_PREVIEW_BYPASS must be "none", "vercel" or "cloudflare-access"');
  if (kind === "vercel" && !secret) throw new Error("FLOWS_PREVIEW_BYPASS vercel needs CODEHAWK_PREVIEW_BYPASS_SECRET");
  if (kind === "cloudflare-access" && (!id || !secret)) throw new Error("FLOWS_PREVIEW_BYPASS cloudflare-access needs CODEHAWK_PREVIEW_BYPASS_CLIENT_ID and CODEHAWK_PREVIEW_BYPASS_SECRET");
  if (kind === "none" && (secret || id)) throw new Error("CODEHAWK_PREVIEW_BYPASS_SECRET is set but FLOWS_PREVIEW_BYPASS is none");
  for (const name of ["CODEHAWK_PREVIEW_BYPASS_SECRET", "CODEHAWK_PREVIEW_BYPASS_CLIENT_ID"]) {
    const value = env[name];
    if (value && (value.length > 512 || /[\r\n\0]/.test(value))) throw new Error(`${name} must be one line of at most 512 characters`);
  }
  const deploymentId = env.FLOWS_DEPLOYMENT_ID;
  if (deploymentId && !/^[1-9]\d{0,15}$/.test(deploymentId)) throw new Error("FLOWS_DEPLOYMENT_ID must be a deployment id");
  const wait = env.FLOWS_PREVIEW_WAIT_SECONDS || "600";
  if (!/^\d+$/.test(wait) || Number(wait) < 30 || Number(wait) > 1800) throw new Error("FLOWS_PREVIEW_WAIT_SECONDS must be an integer from 30 to 1800");
  const bypass: PreviewBypass | null = kind === "vercel" ? { kind, headers: { "x-vercel-protection-bypass": secret! } }
    : kind === "cloudflare-access" ? { kind, headers: { "cf-access-client-id": id!, "cf-access-client-secret": secret! } } : null;
  return { environments, hosts: rawHosts.map((host) => host.toLowerCase()), creators, label: env.FLOWS_PREVIEW_LABEL || "hawk-browser-flows", bypass, deploymentId: deploymentId ? Number(deploymentId) : null, waitSeconds: Number(wait) };
}

export function matchesEnvironment(patterns: string[], name: string): boolean {
  return patterns.some((pattern) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name));
}

export function checkPreviewUrl(raw: unknown, hosts: string[]): { ok: true; origin: string } | { ok: false; reason: string } {
  const refuse = (reason: string) => ({ ok: false as const, reason });
  if (typeof raw !== "string" || !raw) return refuse("the deployment status has no environment_url");
  let url: URL;
  try { url = new URL(raw); } catch { return refuse("the address is not a valid URL"); }
  if (url.protocol !== "https:") return refuse("the address must use https");
  if (url.username || url.password) return refuse("the address must not contain a user name or password");
  if (url.port) return refuse("the address must not name a port");
  const host = url.hostname;
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return refuse("the address must use a host name, not an IP address");
  const allowed = !host.endsWith(".") && hosts.some((entry) => entry.startsWith("*.") ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1 : host === entry);
  if (!allowed) return refuse(`the host ${host} is not in preview-hosts`);
  return { ok: true, origin: url.origin };
}

export function bypassHeadersFor(bypass: BrowserBypass | null, url: string): Record<string, string> {
  try { if (bypass && new URL(url).origin === bypass.origin) return { ...bypass.headers }; } catch { /* Invalid destinations get no bypass. */ }
  return {};
}

export class PreviewRequestError extends Error {
  readonly step: string;
  constructor(step: string) { super(`the preview ${step} lookup failed`); this.step = step; }
}

async function read(github: Pick<GitHub, "request">, path: string, step: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await github.request("GET", path);
      if (response.status >= 400 || response.data == null) throw new Error("missing response");
      return response.data;
    } catch {
      if (attempt === 1) throw new PreviewRequestError(step);
      await sleep(15_000);
    }
  }
}

export async function resolvePreviewPull({ github, repo, sha, pull, label }: { github: Pick<GitHub, "request">; repo: string; sha: string; pull: string | undefined; label: string }): Promise<PreviewPull> {
  const candidates = pull ? [await read(github, `/repos/${repo}/pulls/${pull}`, "pull")]
    : await read(github, `/repos/${repo}/commits/${sha}/pulls?per_page=100`, "pull");
  const candidate = candidates.filter((p: { state: string; head?: { sha?: string } }) => p.state === "open" && p.head?.sha === sha)
    .sort((a: { number: number }, b: { number: number }) => a.number - b.number)[0];
  if (!candidate) return { kind: "skip", reason: "no open pull request has this commit as its head" };
  if (!candidate.labels?.some((entry: { name: string }) => entry.name === label)) return { kind: "skip", reason: `the pull request does not have the ${label} label` };
  if (candidate.draft === true) return { kind: "skip", reason: "the pull request is a draft" };
  if (candidate.head.repo?.full_name !== repo) return { kind: "fork", number: candidate.number };
  return { kind: "run", number: candidate.number };
}

interface Deployment { id: number; sha: string; environment: string; production_environment?: boolean; creator?: { login: string } }
interface DeploymentStatus { state: string; environment_url?: unknown; creator?: { login: string } }
export async function findPreview({ github, repo, sha, config }: { github: Pick<GitHub, "request">; repo: string; sha: string; config: PreviewConfig }): Promise<PreviewLookup> {
  const matches = (d: Deployment) => d.sha === sha && d.production_environment !== true && matchesEnvironment(config.environments, d.environment) && config.creators.includes(d.creator?.login ?? "");
  let deployment: Deployment | undefined;
  if (config.deploymentId !== null) {
    deployment = await read(github, `/repos/${repo}/deployments/${config.deploymentId}`, "deployment");
    if (!deployment || !matches(deployment)) return { kind: "skip", reason: "the deployment is not a preview this workflow tests" };
  } else {
    const all: Deployment[] = [];
    for (let page = 1; page <= 3; page++) {
      const rows: Deployment[] = await read(github, `/repos/${repo}/deployments?sha=${sha}&per_page=100&page=${page}`, "deployments");
      all.push(...rows.filter(matches));
      if (rows.length < 100) break;
    }
    deployment = all.sort((a, b) => b.id - a.id)[0];
  }
  if (!deployment) return { kind: "missing" };
  const { environment, id } = deployment;
  const statuses: DeploymentStatus[] = await read(github, `/repos/${repo}/deployments/${id}/statuses?per_page=100`, "statuses");
  const status = statuses.find((entry) => config.creators.includes(entry.creator?.login ?? ""));
  if (!status) return { kind: "pending", environment };
  if (status.state === "inactive") return { kind: "missing" };
  if (["failure", "error"].includes(status.state)) return { kind: "failed", state: status.state, environment };
  if (status.state !== "success") return { kind: "pending", environment };
  const address = checkPreviewUrl(status.environment_url, config.hosts);
  return address.ok ? { kind: "ready", origin: address.origin, environment, deploymentId: id } : { kind: "refused", environment, reason: address.reason };
}

export async function pollPreview(options: Parameters<typeof findPreview>[0]): Promise<PreviewLookup> {
  const deadline = Date.now() + options.config.waitSeconds * 1000;
  for (;;) {
    const lookup = await findPreview(options);
    if (lookup.kind !== "missing" && lookup.kind !== "pending") return lookup;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { kind: "missing", waitedSeconds: options.config.waitSeconds };
    await sleep(Math.min(15_000, remaining));
  }
}

export async function waitForPreview(origin: string, { headers, fetch = globalThis.fetch, attempts = PREVIEW_READY.attempts, timeoutMs = PREVIEW_READY.timeoutMs, requestTimeoutMs = PREVIEW_READY.requestTimeoutMs, intervalMs = PREVIEW_READY.intervalMs, check = () => {}, sleep: pause = sleep }: { headers: Record<string, string> } & ReadinessOptions): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: number | undefined;
  for (let attempt = 0; attempt < attempts && Date.now() < deadline; attempt++) {
    check();
    try {
      const response = await fetch(new URL(origin).href, { redirect: "manual", headers, signal: AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now()))) });
      lastStatus = response.status;
      await response.body?.cancel();
      if (lastStatus >= 200 && lastStatus < 300) { check(); return; }
    } catch { /* Transport details may contain secrets. */ }
    check();
    if (attempt + 1 < attempts && Date.now() < deadline) await pause(Math.min(intervalMs, deadline - Date.now()));
  }
  if (lastStatus !== undefined && lastStatus >= 300 && lastStatus < 400) {
    throw new Error(`The preview redirected (status ${lastStatus}). It may need its bypass secret, or the address points at a login page.`);
  }
  throw new Error(lastStatus === 401 || lastStatus === 403
    ? `the preview deployment refused access (HTTP ${lastStatus}). A protected preview needs preview-bypass and its secret`
    : "the preview deployment did not become ready");
}

const code = (value: unknown, limit = 80) => cell(value, limit).replace(/`/g, "");
const comment = (body: string) => defang(`${COMMENT_MARKER}\n### Code Hawk test run\n\n${body}`);
export function previewComment({ lookup, sha, config }: { lookup: PreviewLookup; sha: string; config: PreviewConfig }): string {
  const sha12 = code(sha.slice(0, 12));
  switch (lookup.kind) {
    case "missing": return comment(`No successful preview deployment was found for \`${sha12}\`. The flows did not run.\n\nCode Hawk looks for a deployment of this commit in an environment matching ${config.environments.map((p) => `\`${code(p)}\``).join(", ")}, created by ${config.creators.map((p) => `\`${code(p)}\``).join(", ")}.${lookup.waitedSeconds === undefined ? "" : ` Waited ${lookup.waitedSeconds} seconds.`}${lookup.failedStep ? ` The ${code(lookup.failedStep)} lookup failed after one retry.` : ""}`);
    case "pending": return comment(`The preview deployment for \`${sha12}\` in \`${code(lookup.environment)}\` is not ready yet. The flows run when it reports success.`);
    case "failed": return comment(`The preview deployment for \`${sha12}\` in \`${code(lookup.environment)}\` reported ${code(lookup.state)}. The flows did not run.`);
    case "refused": return comment(`The preview deployment for \`${sha12}\` in \`${code(lookup.environment)}\` gave an address Code Hawk does not test: ${code(lookup.reason, 300)}. The flows did not run.`);
    default: throw new Error("previewComment needs a lookup that did not run");
  }
}
export function forkComment(): string {
  return comment("Code Hawk does not run browser flows for pull requests from forks. The flows did not run.");
}
