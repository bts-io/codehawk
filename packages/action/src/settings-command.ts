import { readFile } from "node:fs/promises";
import { CommentEventSchema, ROLES, CAP_JOBS, MODEL_CATALOG, SETTINGS_SECRETS } from "@codehawk/shared";
import { applySettingsCommand, SETTINGS_MAX_BYTES, SETTINGS_PATH } from "../../shared/src/settings-file.ts";
import type { SettingsCommandChange, SettingsCommandResult } from "../../shared/src/settings-file.ts";
import { findSetupPull, upsertSetupPullRequest } from "../../shared/src/setup-pr.ts";
import type { UpsertInput, UpsertResult } from "../../shared/src/setup-pr.ts";
import { ownBotLogin } from "./github.ts";
import { commandSlug } from "./commands.ts";
import { createGitHub } from "./github.ts";
import type { GitHub } from "./github.ts";
import { canWrite, isBot } from "./pr-reply.ts";

type InvalidReason = "usage" | "provider" | "gateway" | "model_name" | "role" | "cap_job" | "amount" | "too_long";
export type SettingsCommand = { kind: "help" } | { kind: "invalid"; reason: InvalidReason } | SettingsCommandChange;
const DIRECT = ["openai", "anthropic", "google"] as const;
const modelName = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
export function parseSettingsCommand(body: unknown, botLogin: unknown): SettingsCommand | null {
  const first = String(body ?? "").split("\n").find((line) => line.trim() !== "");
  if (first === undefined) return null;
  const line = first.replace(/\u200b|\u200c|\u200d|\u2060|\ufeff/g, "").trim().replace(/\s+/g, " ");
  const tokens = line.split(" ");
  const slug = commandSlug(botLogin);
  if (!slug || tokens[0]?.toLowerCase() !== `@${slug}` || tokens[1]?.toLowerCase() !== "settings") return null;
  const invalid = (reason: InvalidReason): SettingsCommand => ({ kind: "invalid", reason });
  if (line.length > 300) return invalid("too_long");
  const rest = tokens.slice(2), keyword = rest[0]?.toLowerCase();
  if (!rest.length || (keyword === "help" && rest.length === 1)) return { kind: "help" };
  if (keyword === "model") {
    const provider = rest[1]?.toLowerCase();
    if (rest.length !== (provider === "cloudflare" ? 6 : 3)) return invalid("usage");
    if (provider === "cloudflare") {
      const upstream = rest[4]!.toLowerCase();
      if (!(DIRECT as readonly string[]).includes(upstream)) return invalid("provider");
      if (![rest[2], rest[3]].every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id!))) return invalid("gateway");
      if (!modelName.test(rest[5]!)) return invalid("model_name");
      return { kind: "model", provider, model: rest[5]!, cloudflare: { account_id: rest[2]!, gateway_id: rest[3]!, upstream: upstream as typeof DIRECT[number] } };
    }
    if (!(DIRECT as readonly string[]).includes(provider!)) return invalid("provider");
    if (!modelName.test(rest[2]!)) return invalid("model_name");
    return { kind: "model", provider: provider as typeof DIRECT[number], model: rest[2]! };
  }
  if (keyword === "job") {
    if (rest.length !== 3) return invalid("usage");
    const role = rest[1]!.toLowerCase();
    if (!ROLES.includes(role)) return invalid("role");
    const model = rest[2]!.toLowerCase() === "default" ? null : rest[2]!;
    if (model !== null && !modelName.test(model)) return invalid("model_name");
    return { kind: "job", role, model };
  }
  if (keyword === "cap") {
    if (rest.length !== 3) return invalid("usage");
    const job = rest[1]!.toLowerCase();
    if (!(CAP_JOBS as readonly string[]).includes(job)) return invalid("cap_job");
    const amount = rest[2]!;
    const value = amount.toLowerCase() === "none" ? null : Number(amount);
    if (value !== null && (!/^(?:0|[1-9]\d{0,4})(?:\.\d{1,2})?$/.test(amount) || !(value > 0 && value <= 10000))) return invalid("amount");
    return { kind: "cap", job: job as typeof CAP_JOBS[number], value };
  }
  return invalid("usage");
}

export const SETTINGS_REPLY_MARKER = "<!-- codehawk:settings -->";
export const SETTINGS_CHANGE_MARKER = "<!-- codehawk:settings-change -->";
export const SETTINGS_WINDOW_SECONDS = 3600;
export const SETTINGS_REPLY_LIMIT = 30;
export const SETTINGS_CHANGE_LIMIT = 10;
export const SETTINGS_PULL_TITLE = "Update Code Hawk settings";
export const SETTINGS_PULL_BODY = "This pull request was opened by a Code Hawk settings command. It changes `.github/codehawk.json` only. Model keys are not part of this file: add them as Actions secrets as described in the [configuration reference](https://codehawk.app/docs/reference/config/). Later settings commands and the setup page add their changes to this pull request. Review the change, then merge it to apply the settings.";
export type SettingsWriter = {
  findSetupPull(repository: string): Promise<{ number: number; url: string; headSha: string } | null | "error">;
  upsert(input: UpsertInput): Promise<UpsertResult>;
};
const quoted = (values: readonly string[]) => values.map((v) => `\`${v}\``).join(", ");
const slugOf = (botLogin: string) => botLogin.replace(/\[bot\]$/i, "");
export function settingsHelp(botLogin: string): string {
  const slug = slugOf(botLogin);
  return [
    "Code Hawk settings commands. Put the command on the first line of a new comment. Each command opens a pull request that changes `.github/codehawk.json`, or adds a commit to the open setup pull request. Only people with write access to this repository can use them.",
    "",
    `- \`@${slug} settings model <provider> <model>\` sets the provider and the default model. Providers: ${quoted(DIRECT)}.`,
    `- \`@${slug} settings model cloudflare <account-id> <gateway-id> <upstream> <model>\` uses Cloudflare AI Gateway. Upstreams: ${quoted(DIRECT)}.`,
    `- \`@${slug} settings job <job> <model>\` sets the model for one job. \`@${slug} settings job <job> default\` goes back to the default model.`,
    `- \`@${slug} settings cap <cap> <usd>\` sets a spend cap in US dollars. \`@${slug} settings cap <cap> none\` removes the cap.`,
    `- \`@${slug} settings help\` shows this list.`,
    "", `Jobs: ${quoted(ROLES)}.`, `Caps: ${quoted(CAP_JOBS)}.`,
    ...Object.entries(MODEL_CATALOG).map(([provider, models]) => `Models for ${provider}: ${quoted(models)}.`),
    "", "Keys stay in Actions secrets and never belong in a comment. Reference: https://codehawk.app/docs/workflows/settings-commands/",
  ].join("\n");
}
const INVALID_TEXT: Record<InvalidReason, string> = {
  usage: "Code Hawk did not understand that settings command.",
  provider: "That provider cannot be set from a comment. Use `openai`, `anthropic`, `google` or `cloudflare`.",
  role: "That is not one of the Code Hawk jobs.", cap_job: "That is not one of the Code Hawk caps.",
  amount: "A cap is a number of US dollars above 0 and at most 10000 with up to two decimals, or `none`.",
  model_name: "That model name is not valid.",
  gateway: "Cloudflare account and gateway IDs use letters, digits, underscores and dashes, up to 64 characters each.",
  too_long: "That command line is too long.",
};
const REPLIES = {
  not_writer: "Only people with write access to this repository can change Code Hawk settings.",
  comment_changed: "This command was edited after it was posted. Post a new comment to change settings.",
  fork_pull: "Code Hawk does not take settings commands on pull requests from forks. Post the command on an issue or on a pull request from this repository.",
  rate_limited: "Code Hawk already made 10 settings changes in this repository in the last hour. Try again later.",
  archived: "This repository is archived, so its settings cannot change.",
  empty_repository: "This repository has no commits yet. Push a first commit, then post the command again.",
  no_model_list: "Code Hawk has no model list for this provider. Edit `.github/codehawk.json` to change it.",
  same_confirm_model: "Weekly confirmation must use a different model from the weekly finders. Pick another model for `weekly_confirm`.",
  no_change: "The settings already say that. Nothing changed.",
  setup_branch_exists: "A `codehawk/setup` branch exists without an open pull request. Delete the branch or open its pull request, then post the command again.",
  setup_branch_moved: "The settings changed while this command ran. Post the command again.",
  github_error: "GitHub did not respond as expected, so nothing changed. Try again shortly.",
} as const;
type ApplyError = Extract<SettingsCommandResult, { ok: false }>["error"];
export type Outcome = keyof typeof REPLIES | Exclude<ApplyError, "not_an_object"> | "ignored" | "help" | "invalid" | "file_not_editable" | "opened" | "added";
type Result = { outcome: Outcome; replied: boolean; reason?: string; pull?: { number: number; url: string } };
const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
function summary(change: SettingsCommandChange): string {
  if (change.kind === "model") return `set the default model to ${change.provider}${change.provider === "cloudflare" ? ` ${change.cloudflare.upstream}` : ""} ${change.model}`;
  if (change.kind === "job") return change.model === null ? `use the default model for ${change.role}` : `set the ${change.role} model to ${change.model}`;
  return change.value === null ? `remove the ${change.job} cap` : `set the ${change.job} cap to ${String(change.value)} USD`;
}

export async function runSettingsCommand(o: { github: Pick<GitHub, "request" | "comment">; writer: SettingsWriter; repo: string; eventName: string | undefined; event: unknown; botLogin: string; now: () => Date; log: (line: string) => void }): Promise<Result> {
  const { github, writer, repo, botLogin } = o;
  const event = CommentEventSchema.parse(o.event) as { action?: string; comment?: { id?: number; body?: string; user?: { login?: string; type?: string } }; issue?: { number?: number; pull_request?: unknown }; sender?: { login?: string } };
  const comment = event.comment ?? {}, user = comment.user ?? {}, issue = event.issue ?? {};
  const ignored = (reason: string): Result => ({ outcome: "ignored", replied: false, reason });
  if (o.eventName !== "issue_comment" || event.action !== "created") return ignored("other_event");
  if (!Number.isSafeInteger(comment.id) || (comment.id ?? 0) <= 0 || !Number.isSafeInteger(issue.number) || (issue.number ?? 0) <= 0) return ignored("invalid_event");
  if (isBot(user)) return ignored("bot_comment");
  if (typeof user.login !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(user.login) || event.sender?.login !== user.login) return ignored("invalid_author");
  const command = parseSettingsCommand(comment.body, botLogin);
  if (!command) return ignored("not_command");
  const reply = async (outcome: Exclude<Outcome, "ignored">, text: string, pull?: { number: number; url: string }): Promise<Result> => {
    let replied = false;
    try { await github.comment(issue.number!, `${text}\n\n${SETTINGS_REPLY_MARKER}${outcome === "opened" || outcome === "added" ? `\n${SETTINGS_CHANGE_MARKER}` : ""}`); replied = true; }
    catch { o.log("settings-command: reply_failed"); }
    return { outcome, replied, ...(pull ? { pull } : {}) };
  };
  const base = `/repos/${repo}`;
  const cutoff = o.now().getTime() - SETTINGS_WINDOW_SECONDS * 1000;
  let replies = 0, changes = 0;
  for (let page = 1; page <= 3; page++) {
    const { data } = await github.request("GET", `${base}/issues/comments?sort=created&direction=desc&since=${encodeURIComponent(new Date(cutoff).toISOString())}&per_page=100&page=${page}`);
    if (!Array.isArray(data)) throw new Error("Invalid issue comments response");
    for (const c of data) {
      if (c.user?.type === "Bot" && ownBotLogin(c.user.login, botLogin) && Date.parse(c.created_at) >= cutoff && typeof c.body === "string" && c.body.includes(SETTINGS_REPLY_MARKER)) {
        replies++;
        if (c.body.includes(SETTINGS_CHANGE_MARKER)) changes++;
      }
    }
    if (data.length < 100) break;
  }
  if (!(await canWrite(github, repo, user.login))) {
    if (replies >= SETTINGS_REPLY_LIMIT) return ignored("reply_limit");
    return reply("not_writer", REPLIES.not_writer);
  }
  let live;
  try { live = (await github.request("GET", `${base}/issues/comments/${comment.id}`)).data; }
  catch (error) { if (statusOf(error) === 404) return ignored("comment_deleted"); throw error; }
  if (live?.body !== comment.body || live?.user?.login !== user.login) return reply("comment_changed", REPLIES.comment_changed);
  if (issue.pull_request) {
    const { data } = await github.request("GET", `${base}/pulls/${issue.number}`);
    if (data?.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) return reply("fork_pull", REPLIES.fork_pull);
  }
  if (command.kind === "help") return reply("help", settingsHelp(botLogin));
  if (command.kind === "invalid") return reply("invalid", `${INVALID_TEXT[command.reason]}\n\n${settingsHelp(botLogin)}`);
  if (changes >= SETTINGS_CHANGE_LIMIT) return reply("rate_limited", REPLIES.rate_limited);
  const metadata = (await github.request("GET", base)).data;
  if (metadata?.archived === true) return reply("archived", REPLIES.archived);
  if (typeof metadata?.default_branch !== "string" || !metadata.default_branch) return reply("github_error", REPLIES.github_error);
  const defaultBranch = metadata.default_branch;
  const pull = await writer.findSetupPull(repo);
  if (pull === "error") return reply("github_error", REPLIES.github_error);
  let baseSha = pull?.headSha;
  if (!pull) {
    try { baseSha = (await github.request("GET", `${base}/git/ref/heads/${defaultBranch.split("/").map(encodeURIComponent).join("/")}`)).data?.object?.sha; }
    catch (error) { if ([404, 409].includes(statusOf(error)!)) return reply("empty_repository", REPLIES.empty_repository); throw error; }
  }
  if (typeof baseSha !== "string" || !/^[0-9a-f]{40}$/i.test(baseSha)) return reply("github_error", REPLIES.github_error);
  const where = pull ? "in the setup pull request" : "on the default branch";
  const fileError = () => reply("file_not_editable", `The \`.github/codehawk.json\` file ${where} is not a JSON object Code Hawk can change. Fix the file, then post the command again.`);
  let existing: unknown, text: string | undefined, found;
  try {
    found = await github.request("GET", `${base}/contents/${SETTINGS_PATH}?ref=${baseSha}`);
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
  }
  if (found) {
    const { data } = found;
    try {
      if (data?.type !== "file" || data.encoding !== "base64" || !Number.isFinite(data.size) || data.size < 0 || data.size > SETTINGS_MAX_BYTES || typeof data.content !== "string" || data.content.length > SETTINGS_MAX_BYTES * 2) return fileError();
      const encoded = data.content.replace(/\s/g, "");
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return fileError();
      const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
      if (bytes.length > SETTINGS_MAX_BYTES) return fileError();
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      existing = JSON.parse(text);
    } catch { return fileError(); }
  }
  const applied = applySettingsCommand(existing, command);
  if (!applied.ok) {
    const { error, field } = applied;
    if (error === "not_an_object") return fileError();
    if (error === "unknown_model") {
      const provider = command.kind === "model" ? command.provider === "cloudflare" ? command.cloudflare.upstream : command.provider : object(existing).provider;
      return reply(error, `\`${command.kind === "cap" ? "" : command.model}\` is not in the Code Hawk model list for ${provider}. Pick one of: ${quoted(applied.models ?? [])}.`);
    }
    if (error === "no_provider") return reply(error, `Choose a provider and a default model first, for example \`@${slugOf(botLogin)} settings model openai gpt-5.6-sol\`.`);
    if (error === "job_not_editable") return reply(error, `The \`${command.kind === "job" ? command.role : ""}\` job sets its own provider in the settings file. Edit \`.github/codehawk.json\` to change it.`);
    if (error === "fallbacks_in_file") return reply(error, `The \`${field?.split(".")[1]}\` job has fallbacks in the settings file that use the current provider. Edit \`.github/codehawk.json\` to change the provider.`);
    if (error === "invalid_settings") return reply(error, `The settings file would not be valid after this change${field && /^[A-Za-z0-9_.]{1,100}$/.test(field) ? ` (\`${field}\`)` : ""}. Fix \`.github/codehawk.json\` first.`);
    return reply(error, REPLIES[error]);
  }
  if (text === applied.text) return reply("no_change", REPLIES.no_change);
  const message = summary(command);
  const files: UpsertInput["files"] = [{ path: SETTINGS_PATH, content: applied.text }];
  const result = await writer.upsert({ repository: repo, defaultBranch, files, commitMessage: `chore(codehawk): ${message}\n\nRequested by ${user.login} in #${issue.number}.`, body: SETTINGS_PULL_BODY, title: SETTINGS_PULL_TITLE, expectedBase: baseSha });
  if (!result.ok) {
    const outcome = result.error === "setup_branch_exists" || result.error === "setup_branch_moved" ? result.error : "github_error";
    return reply(outcome, REPLIES[outcome]);
  }
  const outcome = result.created ? "opened" : "added";
  const paragraphs = [`Code Hawk ${result.created ? "opened" : "added a commit to"} [#${result.number}](${result.url}) to ${message}. The new settings apply once it is merged.`];
  if (command.kind === "model") paragraphs.push(`Add the Actions secret \`${SETTINGS_SECRETS[command.provider]}\` with your key if this repository does not have it yet.`);
  if (applied.cleared.length) paragraphs.push(`These jobs now use the default model because their model is not in the new provider's list: ${quoted(applied.cleared)}.`);
  if (applied.warnings.length) paragraphs.push(`Weekly confirmation now uses the same model as a weekly finder. Set another one with \`@${slugOf(botLogin)} settings job weekly_confirm <model>\`.`);
  return reply(outcome, paragraphs.join("\n\n"), { number: result.number, url: result.url });
}

type Dependencies = {
  github?: Pick<GitHub, "request" | "comment">; writer?: SettingsWriter; readEvent?: (path: string) => Promise<unknown>;
  fetch?: typeof fetch; now?: () => Date; log?: (line: string) => void;
};
export async function main(env: NodeJS.ProcessEnv = process.env, deps: Dependencies = {}): Promise<Result> {
  for (const name of ["GITHUB_REPOSITORY", "GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH", "GITHUB_TOKEN"]) if (!env[name]) throw new Error(`${name} is required`);
  if (!env.BOT_LOGIN || !/^[a-z0-9][a-z0-9-]{0,38}\[bot\]$/.test(env.BOT_LOGIN)) throw new Error("BOT_LOGIN must be an App bot login");
  const repo = env.GITHUB_REPOSITORY!;
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const timedFetch: typeof fetch = (url, init) => (deps.fetch ?? globalThis.fetch)(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  const github = deps.github ?? createGitHub({ repo, token: env.GITHUB_TOKEN!, apiBase: api, fetch: timedFetch });
  const gh = { api, token: env.GITHUB_TOKEN!, userAgent: "codehawk-action", ...(deps.fetch ? { fetch: deps.fetch } : {}) };
  const writer = deps.writer ?? { findSetupPull: (r: string) => findSetupPull(gh, r), upsert: (input: UpsertInput) => upsertSetupPullRequest(gh, input) };
  const event = CommentEventSchema.parse(await (deps.readEvent ?? (async (path: string) => JSON.parse(await readFile(path, "utf8"))))(env.GITHUB_EVENT_PATH!));
  const log = deps.log ?? console.log;
  let replyFailed = false;
  const result = await runSettingsCommand({ github, writer, repo, eventName: env.GITHUB_EVENT_NAME, event, botLogin: env.BOT_LOGIN, now: deps.now ?? (() => new Date()), log: () => { replyFailed = true; } });
  log(`settings-command: ${result.outcome}${result.outcome === "ignored" ? `: ${result.reason}` : ""}`);
  // A failed reply is recorded without a second outcome line or upstream details.
  if (replyFailed) process.stderr.write("settings-command: reply_failed\n");
  return result;
}
