import type { Connection, InferenceConfig } from "./inference-config.ts";
import { ROLES } from "./inference-config.ts";
import { SettingsSchema, SETTINGS_KEYS, CAP_JOBS, CLOUDFLARE, inheritRoute, type Route } from "@codehawk/shared";
import { endpoint } from "@codehawk/shared";
export { CAP_JOBS };
export { SETTINGS_SECRETS } from "@codehawk/shared";
import { SETTINGS_SECRETS } from "@codehawk/shared";
export type CapJob = typeof CAP_JOBS[number];
export type Settings = ReturnType<typeof parseSettings>;
export class SettingsError extends Error {
  readonly kind = "invalid";
  readonly path: string;
  constructor(path: string) { super(`Invalid setting ${path}`); this.path = path; }
}
export type SetupKind = "no_settings" | "invalid_settings" | "missing_key" | "key_rejected" | "unknown_model" | "setup_check_failed";
interface SetupDetails { provider?: string; secret?: string; model?: string; field?: string; status?: number }
export class SetupError extends Error {
  declare provider?: string;
  declare secret?: string;
  declare model?: string;
  declare field?: string;
  declare status?: number;
  declare branch?: string;
  declare settings?: Settings;
  readonly kind: SetupKind;
  constructor(kind: SetupKind, details: SetupDetails = {}) {
    super(heading(kind, details));
    this.kind = kind;
    Object.assign(this, details);
  }
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}
export function parseSettings(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SettingsError("");
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((SETTINGS_KEYS as readonly string[]).includes(key)) picked[key] = value;
    else if (/key|token|secret/i.test(key)) throw new SettingsError(key);
  }
  const parsed = SettingsSchema.safeParse(picked);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const path = [...issue.path, ...(issue.code === "unrecognized_keys" ? [issue.keys[0]!] : [])].join(".");
    throw new SettingsError(path);
  }
  return freeze(parsed.data);
}
export function settingsToInference(settings: Settings) {
  if (!settings.provider) throw new SetupError("no_settings");
  const connections: InferenceConfig["connections"] = {}, profiles: InferenceConfig["profiles"] = {}, roles: InferenceConfig["roles"] = {}, fields: Record<string, string> = {};
  const names = new Map<string, string>();
  const counters: Record<string, number> = {};
  const add = (name: string, route: Route, field: string) => {
    const provider = route.provider!;
    const secret = route.credential ? `CODEHAWK_CREDENTIAL_${route.credential}` : SETTINGS_SECRETS[provider];
    const connection: Connection = { type: provider, secret };
    if (provider === "openai-compatible") connection.base_url = endpoint(route.base_url)!;
    if (provider === "cloudflare") {
      const match = CLOUDFLARE.exec(route.base_url!)!;
      connection.account_id = match[1]!; connection.gateway_id = match[2]!;
    }
    const identity = JSON.stringify(connection);
    let connectionName = names.get(identity);
    if (!connectionName) {
      if (provider === "openai-compatible" || provider === "cloudflare") {
        counters[provider] = (counters[provider] ?? 0) + 1;
        connectionName = `${provider === "cloudflare" ? "cloudflare" : "compatible"}_${counters[provider]}`;
      } else connectionName = `${provider}${route.credential ? `_slot${route.credential}` : ""}`;
      names.set(identity, connectionName); connections[connectionName] = connection;
    }
    profiles[name] = { connection: connectionName, model: route.model!,
      ...(provider === "cloudflare" ? { provider: route.upstream! } : {}),
      ...(route.reasoning_effort !== undefined ? { reasoning_effort: route.reasoning_effort } : {}),
      ...(route.price !== undefined ? { price: { ...route.price } } : {}),
    };
    fields[name] = field;
  };
  add("default", settings, "model");
  for (const role of ROLES) {
    const job = settings.jobs?.[role];
    if (!job) { roles[role] = { profile: "default", fallbacks: [] }; continue; }
    const route = inheritRoute(settings, job);
    add(role, route, `jobs.${role}.model`);
    const fallbacks = (job.fallbacks ?? []).map((fallback, i) => {
      const name = `${role}_fallback_${i + 1}`;
      add(name, inheritRoute(route, fallback, true), `jobs.${role}.fallbacks.${i}.model`);
      return name;
    });
    roles[role] = { profile: role, fallbacks };
  }
  return freeze({ config: { connections, profiles, default_profile: "default", roles } satisfies InferenceConfig, fields });
}

import type { Spend } from "./gateway.ts";
export function capFor(settings: Settings, job: CapJob): number | null {
  return settings.caps?.[job] ?? null;
}
export function spendLine(spend: Pick<Spend, "spent" | "cap">) {
  return `Model spend $${spend.spent().toFixed(4)}${spend.cap === null ? " (uncapped)" : ` of the $${spend.cap} cap`}`;
}

import type { GitHub } from "./github.ts";
import { ownBotLogin } from "./github.ts";
import { InferenceError } from "./inference.ts";
import { appendFileSync } from "node:fs";

export const SETUP_MARKER = "<!-- codehawk:setup -->";
const LABELS: Record<string, string> = { openai: "OpenAI", anthropic: "Anthropic", google: "Google", "openai-compatible": "the OpenAI-compatible endpoint", cloudflare: "Cloudflare AI Gateway" };
const sentenceLabel = (provider = "") => ({ openai: "The OpenAI API", anthropic: "The Anthropic API", google: "The Google API", "openai-compatible": "The OpenAI-compatible endpoint", cloudflare: "The Cloudflare AI Gateway" })[provider] ?? provider;
function heading(kind: SetupKind, d: SetupDetails) {
  switch (kind) {
    case "no_settings": return "Code Hawk needs a provider and a model.";
    case "invalid_settings": return "Code Hawk could not read its settings.";
    case "missing_key": return `Code Hawk has no key for ${LABELS[d.provider!]}.`;
    case "key_rejected": return `${sentenceLabel(d.provider)} refused the key in \`${d.secret}\`.`;
    case "unknown_model": return `${sentenceLabel(d.provider)} does not offer the model \`${d.model}\` to this key.`;
    case "setup_check_failed": return "Code Hawk could not check its settings.";
  }
}
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
interface ReadOptions { github: Pick<GitHub, "request">; repo: string; path: string }
export async function settingsPending({ github, repo, path, pull }: ReadOptions & { pull: number }): Promise<boolean> {
  if (!path || path.startsWith("/") || path.includes("..")) return false;
  try {
    const { data: repository } = await github.request("GET", `/repos/${repo}`);
    const branch = repository.default_branch;
    if (typeof branch !== "string" || !branch) return false;
    const { data: pr } = await github.request("GET", `/repos/${repo}/pulls/${pull}`);
    if (pr.base?.ref !== branch) return false;
    try {
      await github.request("GET", `/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`);
      return false;
    } catch (error) { if ((error as { status?: number }).status !== 404) return false; }
    for (let page = 1; page <= 30; page++) {
      const { data } = await github.request("GET", `/repos/${repo}/pulls/${pull}/files?per_page=100&page=${page}`);
      if (!Array.isArray(data)) return false;
      if (data.some((file: { filename?: string; status?: string }) => file.filename === path && file.status === "added")) return true;
      if (data.length < 100) return false;
    }
  } catch { /* Only a confirmed addition gets the neutral result. */ }
  return false;
}
export async function reportSettingsPending({ github, repo, pull, botLogin, env, log = console.log }: {
  github: CommentGitHub; repo: string; pull: number; botLogin: string; env: NodeJS.ProcessEnv; log?: (line: string) => void;
}) {
  await reportSetup({ github, repo, pull, botLogin, body: null });
  log("::notice title=Code Hawk setup::This pull request adds .github/codehawk.json. Code Hawk reviews pull requests after it is merged.");
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, "This pull request adds `.github/codehawk.json`. Code Hawk reviews pull requests after it is merged.\n");
}
export async function readSettings({ github, repo, path }: ReadOptions) {
  if (!path || path.startsWith("/") || path.includes("..")) throw new SetupError("invalid_settings", { field: "config_path" });
  const { data } = await github.request("GET", `/repos/${repo}`);
  const branch: string = data.default_branch;
  if (typeof branch !== "string" || !branch) throw new SetupError("invalid_settings", { field: "default_branch" });
  let text: string | null = null;
  try {
    const { data } = await github.request("GET", `/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`);
    text = Buffer.from(data.content, "base64").toString("utf8");
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
    // Repository metadata is visible even when an installation cannot read contents.
    await github.request("GET", `/repos/${repo}/contents/?ref=${encodeURIComponent(branch)}`);
  }
  try {
    let raw: unknown;
    try { raw = text === null ? {} : JSON.parse(text); } catch { throw new SetupError("invalid_settings", { field: "" }); }
    return { branch, settings: parseSettings(raw) };
  } catch (error) {
    const problem = error instanceof SettingsError ? new SetupError("invalid_settings", { field: error.path }) : error;
    if (problem instanceof SetupError) problem.branch = branch;
    throw problem;
  }
}
export interface Setup { branch: string; settings: Settings; inference: InferenceConfig; fields: Record<string, string> }
const environments = new WeakMap<Setup, NodeJS.ProcessEnv>();
export function setupFromSettings(settings: Settings, env: NodeJS.ProcessEnv, branch = "main"): Setup {
  try {
    const { config, fields } = settingsToInference(settings);
    const setup = { branch, settings, inference: config, fields };
    environments.set(setup, env);
    return setup;
  } catch (error) {
    if (error instanceof SetupError) { error.branch = branch; error.settings = settings; }
    throw error;
  }
}
export async function resolveSetup({ env, ...options }: ReadOptions & { env: NodeJS.ProcessEnv }) {
  const { branch, settings } = await readSettings(options);
  return setupFromSettings(settings, env, branch);
}
type ProbeFetch = (url: string, init: RequestInit) => Promise<Response>;
export async function checkSetup({ setup, roles, fetch = globalThis.fetch, timeoutMs = 10_000, warn = console.warn }: { setup: Setup; roles: string[]; fetch?: ProbeFetch; timeoutMs?: number; warn?: (line: string) => void }) {
  const env = environments.get(setup)!;
  const names = [...new Set(roles.flatMap((role) => [setup.inference.roles[role]!.profile, ...setup.inference.roles[role]!.fallbacks]))];
  for (const name of names) {
    const connection = setup.inference.connections[setup.inference.profiles[name]!.connection]!;
    const secret = connection.secret, value = env[secret];
    if (typeof value !== "string" || !value.trim() || value.length > 8192 || /[\r\n]/.test(value)) throw new SetupError("missing_key", { provider: connection.type, secret });
  }
  const seen = new Set<string>(), lists = new Map<string, string[] | null>();
  for (const name of names) {
    const profile = setup.inference.profiles[name]!, connection = setup.inference.connections[profile.connection]!;
    const provider = connection.type, secret = connection.secret;
    const details = { provider, secret, model: profile.model, field: setup.fields[name]! };
    if (provider === "cloudflare") continue;
    const identity = `${profile.connection}:${profile.model}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (lists.has(profile.connection)) {
      const ids = lists.get(profile.connection);
      if (ids && !ids.includes(profile.model)) throw new SetupError("unknown_model", details);
      continue;
    }
    const key = env[secret]!;
    const headers: Record<string, string> = provider === "anthropic" ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
      : provider === "google" ? { "x-goog-api-key": key } : { authorization: `Bearer ${key}` };
    const url = provider === "openai-compatible" ? `${connection.base_url}/models`
      : `${provider === "openai" ? "https://api.openai.com/v1" : provider === "anthropic" ? "https://api.anthropic.com/v1" : "https://generativelanguage.googleapis.com/v1beta"}/models/${encodeURIComponent(profile.model)}`;
    let response: Response;
    try { response = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" }); }
    catch (error) {
      const reason = (error as Error).name === "TimeoutError" || (error as Error).name === "AbortError" ? "timeout" : "network error";
      warn(`Code Hawk could not check the ${LABELS[provider]!.replace(/^the /, "")} key (${reason}). The run continues.`);
      if (provider === "openai-compatible") lists.set(profile.connection, null);
      continue;
    }
    const status = response.status;
    if (status === 401 || status === 403) throw new SetupError("key_rejected", { ...details, status });
    if (provider === "google" && status === 400) {
      let invalid = false;
      try {
        const body = await response.json() as { error?: { details?: { reason?: string }[] } };
        invalid = body?.error?.details?.some((d: { reason?: string }) => d.reason === "API_KEY_INVALID") === true;
      } catch { /* A body that cannot identify an API key failure is inconclusive. */ }
      throw new SetupError(invalid ? "key_rejected" : "setup_check_failed", { ...details, status });
    }
    if (provider === "openai-compatible") {
      lists.set(profile.connection, null);
      if (status === 404) continue;
      if (status === 200) {
        try {
          const body = await response.json() as { data?: { id: string }[] };
          if (Array.isArray(body?.data) && body.data.every((v: { id?: unknown } | null) => v && typeof v.id === "string")) lists.set(profile.connection, body.data.map((v: { id: string }) => v.id));
        } catch { warn(`Code Hawk could not check the OpenAI-compatible endpoint key (network error). The run continues.`); }
        const ids = lists.get(profile.connection);
        if (ids && !ids.includes(profile.model)) throw new SetupError("unknown_model", details);
        continue;
      }
    } else if (status === 404) throw new SetupError("unknown_model", details);
    if (status === 200) {
      try { await response.json(); } catch { warn(`Code Hawk could not check the ${LABELS[provider]!.replace(/^the /, "")} key (network error). The run continues.`); }
    }
    if (status !== 200) warn(`Code Hawk could not check the ${LABELS[provider]!.replace(/^the /, "")} key (HTTP ${status}). The run continues.`);
  }
}
export function setupErrorFrom(error: unknown, setup: Setup): SetupError | null {
  if (!(error instanceof InferenceError) || error.kind !== "http" || ![401, 403, 404].includes(error.status!)) return null;
  const profile = setup.inference.profiles[error.profile!];
  if (!profile) return null;
  const connection = setup.inference.connections[profile.connection]!;
  return new SetupError(error.status === 404 ? "unknown_model" : "key_rejected", { provider: connection.type, secret: connection.secret, model: profile.model, field: setup.fields[error.profile!]!, status: error.status! });
}
export function setupMessage(error: SetupError, { path, branch }: { path: string; branch: string }) {
  const d = error;
  const title = `**${error.message}**`;
  let text: string;
  const reference = "https://codehawk.app/docs/reference/config/#models-and-spend-caps";
  switch (error.kind) {
    case "no_settings": text = `${title} \`${path}\` on the default branch \`${branch}\` does not name them.\n\nAdd these two settings to the file on \`${branch}\`:\n\n\`\`\`json\n{ "provider": "openai", "model": "your-model-id" }\n\`\`\`\n\nThen save the provider key as the repository or organisation secret \`CODEHAWK_OPENAI_API_KEY\`. Settings are read only from the default branch.`; break;
    case "invalid_settings": text = `${title} ${d.field ? `In \`${path}\` on \`${branch}\`, the setting \`${d.field}\` is not valid.` : `\`${path}\` on \`${branch}\` is not valid JSON.`}\n\nCorrect ${d.field ? "that setting" : "the file"} on \`${branch}\`. The settings reference lists every allowed value: ${reference}`; break;
    case "missing_key": text = `${title} The settings on \`${branch}\` use ${LABELS[d.provider!]}, but the secret \`${d.secret}\` is empty or is not passed to the workflow.\n\nSave the key as a repository or organisation secret named \`${d.secret}\`, and pass it to the Code Hawk workflow under \`secrets:\`.`; break;
    case "key_rejected": text = `${title} It answered ${d.status} when Code Hawk checked the key.\n\nCreate a new key with the provider, save it as \`${d.secret}\`, and run the workflow again.`; break;
    case "unknown_model": text = `${title} It is set as \`${d.field}\` in \`${path}\` on \`${branch}\`.

Check the model id in the provider's model list, then correct \`${d.field}\` on \`${branch}\`.`; break;
    case "setup_check_failed": text = `${title} The provider answered ${d.status} while Code Hawk checked the settings.\n\nCheck the provider settings on \`${branch}\` and run the workflow again.`; break;
  }
  return `${SETUP_MARKER}\n${text}`;
}
type CommentGitHub = Pick<GitHub, "listIssueComments" | "comment" | "updateComment" | "request">;
export async function reportSetup({ github, repo, pull, botLogin, body }: { github: CommentGitHub; repo: string; pull: number; botLogin: string; body: string | null }) {
  const comment = (await github.listIssueComments(pull)).filter((c) => c.user?.type === "Bot" && ownBotLogin(c.user.login, botLogin) && c.body?.startsWith(SETUP_MARKER)).sort((a, b) => a.id! - b.id!)[0];
  if (body === null) { if (comment) await github.request("DELETE", `/repos/${repo}/issues/comments/${comment.id}`); }
  else if (comment) await github.updateComment(comment.id!, body);
  else await github.comment(pull, body);
}
export function setupSummary(body: string, { append = (text: string) => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text); }, error = (text: string) => console.error(`::error title=Code Hawk settings::${text}`) }: { append?: (text: string) => void; error?: (text: string) => void } = {}) {
  append(`${body}\n`);
  error(/\*\*(.+?)\*\*/.exec(body)?.[1] ?? "Code Hawk could not check its settings.");
}
export function settingsEditNote(files: string[], path: string, branch: string) {
  return files.includes(path)
    ? `This pull request changes \`${path}\`. Code Hawk reviewed it with the settings on \`${branch}\`. The new settings apply after the change is merged.` : null;
}

import type { createInference } from "./inference.ts";
export function monitorInference(client: ReturnType<typeof createInference>, setup: Setup) {
  let problem: SetupError | null = null;
  const observe = <T extends (...args: never[]) => Promise<unknown>>(call: T): T => (async (...args: never[]) => {
    try { return await call(...args); }
    catch (error) { problem ??= setupErrorFrom(error, setup); throw error; }
  }) as T;
  return {
    client: { ...client, complete: observe(client.complete), completeJson: observe(client.completeJson),
      forRole: (...args: Parameters<typeof client.forRole>) => {
        const bound = client.forRole(...args);
        return { ...bound, complete: observe(bound.complete), completeJson: observe(bound.completeJson) };
      },
    },
    problem: () => problem,
  };
}
export function reportSpend(spend: Pick<Spend, "cap" | "spent">, env: NodeJS.ProcessEnv, log = console.log) {
  const line = spendLine(spend);
  log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
}
export function reportProblem(error: SetupError, env: NodeJS.ProcessEnv, path: string, setup?: Setup, spend?: Pick<Spend, "cap" | "spent">, job: CapJob = "pr_review") {
  const body = setupMessage(error, { path, branch: setup?.branch ?? error.branch ?? "main" });
  setupSummary(body, { append: (text) => { if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text); } });
  reportSpend(spend ?? { cap: capFor(setup?.settings ?? error.settings ?? parseSettings({}), job), spent: () => 0 }, env);
  return { result: { setupProblem: error.kind }, body };
}

export function setupComments(github: Pick<GitHub, "request" | "comment">, repo: string): CommentGitHub {
  return { ...github,
    listIssueComments: async (pull: number) => {
      const comments = [];
      for (let page = 1; ; page++) {
        const { data } = await github.request("GET", `/repos/${repo}/issues/${pull}/comments?per_page=100&page=${page}`);
        comments.push(...data);
        if (data.length < 100) return comments;
      }
    },
    updateComment: async (id: number, body: string) => {
      const { data } = await github.request("PATCH", `/repos/${repo}/issues/comments/${id}`, { body });
      return { id: data.id, url: data.html_url };
    },
  };
}
