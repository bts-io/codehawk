import { CommentEventSchema, PullRequestEventSchema } from "@codehawk/shared";
export type RequestGitHub = Pick<GitHub, "request" | "requestText" | "comment" | "replyToReviewComment" | "createPull">;
import type { GitHub, IssueComment } from "./github.ts";
import type { FixSettings, FixResult, FixRecord, FixStageOptions, WorkingTree } from "./fix-issues.ts";
import type { PullInfo } from "./pr-review-api.ts";
import type { CommentEvent } from "./pr-reply.ts";
import type { Exec } from "./child-sandbox.ts";
export interface RequestSource { kind: "finding" | "summary" | "check"; key: string; title: string; details: string; paths: string[]; line: number | null; check: { jobId: number; checkRunId: number; name: string } | null; log: string }
export interface RequestReply { kind: string; pull: number; commentId?: number | undefined }
export interface FixRequest { version: number; repo: string; pull: number; requester: string; comment: { kind: string; id: number }; reply: RequestReply; head: { ref: string; sha: string }; base: { ref: string; sha: string }; settings: FixSettings; source: RequestSource }
export interface ResolvedRequest { status: string; reason?: string; reply?: RequestReply | null; request?: FixRequest | null; settingsBranch?: string }
interface SourceResolution { source?: RequestSource; reason?: string }
interface SourceOptions { github: RequestGitHub; repo: string; pull: PullInfo; botLogin: string }
interface PublishOutcome { status: string; reason?: unknown; pull?: { number: number; url: string } }
interface Dependencies { github?: RequestGitHub; cwd?: string; head?: () => string; exec?: Exec; tree?: WorkingTree; makeGateway?: FixStageOptions["makeGateway"] }
import { ownBotLogin, hasMarker } from "./github.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { childEnv } from "./child-env.ts";
import { createSandboxRunner } from "./child-sandbox.ts";
import { DEFAULT_CONFIG_PATH, DEFAULTS, resolveConfig } from "./config.ts";
import { buildFixCommit, configAt, PATH_TOKEN, recordProblems, runFixStage, workingTree } from "./fix-issues.ts";
import { fingerprintOf, createGitHub, defang, modelText } from "./github.ts";
import { capFor, parseSettings, readSettings, setupFromSettings, checkSetup, SetupError, SettingsError, reportProblem, reportSpend, monitorInference, reportSetup, setupComments, setupSummary, type Settings, type Setup } from "./settings.ts";
import { createInference } from "./inference.ts";
import { canWrite, isBot, pages, parseFixCommand } from "./pr-reply.ts";
import { SUMMARY_MARKER, summaryState } from "./pr-summary.ts";
import type { PathOrFileDescriptor } from "node:fs";

export { parseFixCommand };
export const FIX_REQUEST_MARKER = "<!-- codehawk:fix-request -->";

const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const LIMITS = { title: 300, details: 1500, log: 12_000, path: 300 };
const PROMPT_BODY_CHARS = 6000;
const LOG_LINES = 200;
const MAX_PATHS = 20;
const NO_FILE = "the check log does not name a file in this repository that a fix could change";

const slugOf = (botLogin: unknown) => String(botLogin ?? "").replace(/\[bot\]$/i, "");
const usageLine = (botLogin: unknown) => {
  const slug = slugOf(botLogin);
  return `Ask with "@${slug} fix" in reply to a finding, "@${slug} fix finding <number>" or "@${slug} fix check <id>" on the pull request.`;
};
const oneLine = (text: unknown, max: number|undefined) => modelText(text).replace(/\s+/g, " ").trim().slice(0, max);

function draftTitleSummary(summary: string) {
  const limit = 80;
  const line = oneLine(summary, undefined);
  if (line.length <= limit) return line;
  const boundary = line.lastIndexOf(" ", limit - 1);
  const shortened = line.slice(0, boundary === -1 ? limit - 1 : boundary);
  const trimmed = shortened.replace(/\p{Surrogate}$/u, "")
    .replace(/(?:(?:^|[ ,])(?:and|or|but|so|to|the|a|an|of|with|for|in|on|at|by)|[ ,])+$/i, "");
  return `${trimmed}…`;
}

const plainLine = (text: unknown, max: number|undefined) => modelText(text).replace(/[`\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const exact = (value: object, keys: string[]) => Object.keys(value).length === keys.length && keys.every((k: string) => k in value);
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount: (n: unknown) => n is number = (n): n is number => Number.isInteger(n) && (n as number) > 0;
const isBranch = (ref: unknown) => typeof ref === "string" && BRANCH.test(ref) && !ref.includes("..");
const isSha = (sha: unknown) => typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha);
const isSafePath = (path: unknown): path is string => typeof path === "string" && path.length <= LIMITS.path && PATH_TOKEN.test(path) && !path.split("/").includes("..") && !path.startsWith("/");

// Check log evidence

const FAILURE_LINE = /\b(FAIL|FAILED|failed|Error|AssertionError|not ok|panicked|Traceback)\b/;

function pathOfToken(token: string) {
  let text = token.replace(/^[('"]+/, "").replace(/[)'",;:]+$/, "").replace(/:\d+(?::\d+)?$/, "");
  if (text.startsWith("./")) text = text.slice(2);
  return text;
}

/**
 * What a failed check's log can prove: the last lines cleaned of timestamps, colours and markers, and the repository
 * paths named on failure lines and the five lines after them. `enough` needs both a failure line and a path.
 */
export function checkEvidence(text: string) {
  const cleaned = String(text ?? "").split("\n")
    .map((line) => modelText(line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")).replace(/\r/g, ""))
    .filter((line) => line.trim() !== "" && !/^##\[(group|endgroup)\]/.test(line));
  const kept = cleaned.slice(-LOG_LINES);
  const excerpt = kept.join("\n").slice(-LIMITS.log);
  const near = new Set<number>();
  let failures = 0;
  kept.forEach((line, i) => {
    if (!FAILURE_LINE.test(line)) return;
    failures++;
    for (let j = i; j <= Math.min(i + 5, kept.length - 1); j++) near.add(j);
  });
  const paths: string[] = [];
  for (const i of [...near].sort((a, b) => a - b)) {
    for (const token of kept[i]!.split(/\s+/)) {
      const path = pathOfToken(token);
      if (PATH_TOKEN.test(path) && !path.split("/").includes("..") && !path.startsWith("/") && !paths.includes(path)) paths.push(path);
    }
  }
  const found = paths.slice(0, MAX_PATHS);
  const enough = failures > 0 && found.length > 0;
  return { enough, paths: found, excerpt, reason: enough ? "" : NO_FILE };
}

// Settings

function settingsProblems(settings: unknown) {
  if (!isObject(settings)) return ["settings must be an object"];
  const keys = [...Object.keys(DEFAULTS.fix_issues), "max_usd", "max_usd_per_issue"];
  if (!exact(settings, keys)) return ["settings must hold exactly the fix_issues keys"];
  const { max_usd, max_usd_per_issue, ...rest } = settings;
  for (const value of [max_usd, max_usd_per_issue]) if (value !== null && !(typeof value === "number" && Number.isFinite(value) && value > 0)) return ["settings caps are not valid"];
  const problems = [];
  try {
    const resolved = resolveConfig({ fix_issues: rest }).fix_issues;
    if (!isDeepStrictEqual(resolved, rest)) problems.push("settings are not resolved");
  } catch (error) {
    problems.push(`settings are not valid: ${(error as Error).message}`);
  }
  if (Array.isArray(settings.test_commands) && !settings.test_commands.length) problems.push("settings.test_commands is empty");
  return problems;
}

// Request validation

const stringList = (v: unknown, max: number, each: (item: unknown) => item is string): v is string[] => Array.isArray(v) && v.length <= max && v.every(each);

/** Everything wrong with a request. It crosses jobs as a file, so each stage checks it again. */
export function requestProblems(request: unknown) {
  if (!isObject(request)) return ["the request is not an object"];
  const problems = [];
  const keys = ["version", "repo", "pull", "requester", "comment", "reply", "head", "base", "settings", "source"];
  if (!exact(request, keys)) problems.push("the request has an unknown or missing field");
  if (request.version !== 1) problems.push("version must be 1");
  if (typeof request.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(request.repo)) problems.push("repo is not owner/name");
  if (!isCount(request.pull)) problems.push("pull must be a positive whole number");
  if (typeof request.requester !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(request.requester)) problems.push("requester is not a login");

  const comment = request.comment;
  if (!isObject(comment) || !exact(comment, ["kind", "id"]) || !["review", "issue"].includes(comment.kind as string) || !isCount(comment.id)) {
    problems.push("comment must hold a kind and an id");
  }
  const reply = request.reply;
  if (!isObject(reply)) problems.push("reply must be an object");
  else if (reply.kind === "review") {
    if (!exact(reply, ["kind", "pull", "commentId"]) || reply.pull !== request.pull || !isCount(reply.commentId)) problems.push("reply is not a review reply");
  } else if (reply.kind === "issue") {
    if (!exact(reply, ["kind", "pull"]) || reply.pull !== request.pull) problems.push("reply is not an issue reply");
  } else problems.push("reply.kind must be review or issue");

  for (const name of ["head", "base"]) {
    const value = request[name];
    if (!isObject(value) || !exact(value, ["ref", "sha"]) || !isBranch(value.ref) || !isSha(value.sha)) problems.push(`${name} must hold a branch name and a 40 hex sha`);
  }
  problems.push(...settingsProblems(request.settings));

  const source = request.source;
  if (!isObject(source) || !exact(source, ["kind", "key", "title", "details", "paths", "line", "check", "log"])) {
    problems.push("source has an unknown or missing field");
    return problems;
  }
  if (!["finding", "summary", "check"].includes(source.kind as string)) problems.push("source.kind must be finding, summary or check");
  if (typeof source.key !== "string" || !/^[1-9]\d{0,15}$/.test(source.key)) problems.push("source.key must be a number");
  if (typeof source.title !== "string" || source.title.length > LIMITS.title) problems.push(`source.title must be text of at most ${LIMITS.title} characters`);
  if (typeof source.details !== "string" || source.details.length > LIMITS.details) problems.push(`source.details must be text of at most ${LIMITS.details} characters`);
  if (typeof source.log !== "string" || source.log.length > LIMITS.log) problems.push(`source.log must be text of at most ${LIMITS.log} characters`);
  if (!stringList(source.paths, MAX_PATHS, isSafePath) || !source.paths.length) problems.push("source.paths must list repository paths");
  if (source.line !== null && !isCount(source.line)) problems.push("source.line must be null or a positive whole number");
  const check = source.check;
  if (source.kind === "check") {
    if (!isObject(check) || !exact(check, ["jobId", "checkRunId", "name"]) || !isCount(check.jobId) || !isCount(check.checkRunId) ||
      typeof check.name !== "string" || check.name.length > LIMITS.title) problems.push("source.check must hold a job id, a check run id and a name");
    else if (source.key !== String(check.jobId)) problems.push("source.key must be the job id");
  } else if (check !== null) problems.push("source.check must be null");
  return problems;
}

// Resolve

async function isFile(github: Pick<GitHub, "request">, repo: string, path: string, ref: string) {
  try {
    const { data } = await github.request("GET", `/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
    return !Array.isArray(data) && !["dir", "submodule", "symlink"].includes(data?.type);
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) return false;
    throw error;
  }
}

const secondParagraph = (body: string|null|undefined) => oneLine(String(body ?? "").split(/\n\s*\n/)[1] ?? "", LIMITS.details);
const isOwnFinding = (comment: IssueComment, botLogin: unknown) => comment?.user?.type === "Bot" && ownBotLogin(comment.user.login, botLogin) && Boolean(fingerprintOf(comment.body));

async function lineFinding({ github, repo, pull, comment, botLogin }: SourceOptions & { comment: IssueComment }): Promise<SourceResolution> {
  const { data: root } = await github.request("GET", `/repos/${repo}/pulls/comments/${comment.in_reply_to_id}`);
  const first = String(root?.body ?? "").split("\n")[0];
  const title = /^(?:Bug|Security): \[[^\]]+\] (.+)$/.exec(first!)?.[1];
  if (!isOwnFinding(root, botLogin) || !title) return { reason: "this thread is not a Code Hawk finding" };
  if (!Number.isInteger(root.line) || root.commit_id !== pull.head.sha) return { reason: "the finding is outdated, the code it pointed at has changed" };
  return { source: { kind: "finding", key: String(root.id), title: oneLine(title, LIMITS.title), details: secondParagraph(root.body), paths: [root.path],
    line: root.line, check: null, log: "" } };
}

const SUMMARY_LINE = /^(\d+)\. \*\*(.+)\*\* \((?:security|bug), (?:blocker|small|theoretical)\) at `([^`]+):(\d+)`$/;

async function summaryFinding({ github, repo, pull, number, botLogin, index }: SourceOptions & { number: number; index: number }): Promise<SourceResolution> {
  const comments = await pages(github, `/repos/${repo}/issues/${number}/comments`);
  const summary = comments.filter((c) => c.user?.type === "Bot" && ownBotLogin(c.user.login, botLogin) && hasMarker(c.body, SUMMARY_MARKER)).at(-1);
  if (!summary) return { reason: "there is no Code Hawk summary on this pull request" };
  if (summaryState(summary.body)?.sha !== pull.head.sha) return { reason: "the summary is for an older commit, wait for the review of the current commit" };
  const entry = String(summary.body).split("\n").map((line) => SUMMARY_LINE.exec(line)).find((m) => m && Number(m[1]) === index);
  if (!entry) return { reason: `the summary has no finding ${index}` };
  const [, , rawTitle, file, rawLine] = entry;
  const line = Number(rawLine);
  if (!isSafePath(file) || !isCount(line)) return { reason: `finding ${index} in the summary does not name a file` };
  const reviewComments = await pages(github, `/repos/${repo}/pulls/${number}/comments`);
  const detail = reviewComments.find((c) => isOwnFinding(c, botLogin) && c.path === file && c.line === line);
  return { source: { kind: "summary", key: String(index), title: oneLine(rawTitle, LIMITS.title), details: detail ? secondParagraph(detail.body) : "",
    paths: [file], line, check: null, log: "" } };
}

async function failedCheck({ github, repo, pull, jobId }: Omit<SourceOptions, "botLogin"> & { jobId: number }): Promise<SourceResolution> {
  const base = `/repos/${repo}`;
  const notFound = `check ${jobId} was not found in this repository`;
  let job;
  try {
    ({ data: job } = await github.request("GET", `${base}/actions/jobs/${jobId}`));
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) return { reason: notFound };
    throw error;
  }
  const jobName = oneLine(job?.name ?? String(jobId), 80);
  if (job.status !== "completed" || job.conclusion !== "failure") return { reason: `check ${jobName} did not fail` };
  if (job.head_sha !== pull.head.sha) return { reason: `check ${jobName} ran on an older commit` };
  const untied = { reason: `check ${jobName} could not be tied to a check run of this repository` };
  let checkRunId;
  try {
    const url = new URL(String(job.check_run_url ?? ""));
    const match = new RegExp(`^${`/repos/${repo}/check-runs/`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([1-9]\\d{0,15})$`).exec(url.pathname);
    if (!match) return untied;
    checkRunId = Number(match[1]);
  } catch {
    return untied;
  }
  let run;
  try {
    ({ data: run } = await github.request("GET", `${base}/check-runs/${checkRunId}`));
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) return untied;
    throw error;
  }
  const name = oneLine(run?.name || job.name || String(jobId), LIMITS.title);
  if (run.app?.slug !== "github-actions") return { reason: "only GitHub Actions checks in this repository can be fixed, their logs are the evidence" };
  if (run.status !== "completed" || run.conclusion !== "failure") return { reason: `check ${name} did not fail` };
  if (run.head_sha !== pull.head.sha || job.head_sha !== pull.head.sha) return { reason: `check ${name} ran on an older commit` };
  const log = await github.requestText("GET", `${base}/actions/jobs/${jobId}/logs`);
  const evidence = checkEvidence(log);
  if (!evidence.enough) return { reason: evidence.reason };
  const paths = [];
  for (const path of evidence.paths) if (await isFile(github, repo, path, pull.head.sha)) paths.push(path);
  if (!paths.length) return { reason: NO_FILE };
  return { source: { kind: "check", key: String(job.id), title: name, details: "", paths, line: null,
    check: { jobId: job.id, checkRunId, name }, log: evidence.excerpt } };
}

/**
 * Turns a comment into a checked fix request, or says why not. Every refusal writes nothing. `ignored` means the comment
 * is not for this workflow and no API call was made.
 */
export async function resolveRequest({ github, repo, eventName, event: givenEvent, botLogin, configPath = DEFAULT_CONFIG_PATH, log = () => {} }: { github: RequestGitHub; repo: string; eventName: string | undefined; event: unknown; botLogin: string; configPath?: string; log?: (message: string) => void }): Promise<ResolvedRequest> {
  const event = CommentEventSchema.parse(givenEvent) as CommentEvent;
  const ignored = (reason: string) => ({ status: "ignored", reason });
  const comment = event?.comment;
  const review = eventName === "pull_request_review_comment";
  if (!comment || (!review && eventName !== "issue_comment") || (event.action && event.action !== "created")) return ignored("not a new comment");
  if (isBot(comment.user)) return ignored("bot comment");
  if (review ? !comment.in_reply_to_id : !event.issue?.pull_request) return ignored(review ? "not a reply in a thread" : "comment on an issue");
  const command = parseFixCommand(comment.body, botLogin);
  if (!command) return ignored("not a fix command");
  const number = review ? event.pull_request?.number : event.issue?.number;
  if (!isCount(number)) return ignored("no pull request number");
  const reply: RequestReply = review ? { kind: "review", pull: number, commentId: comment.in_reply_to_id! } : { kind: "issue", pull: number };
  const refused = (reason: string) => {
    log(`fix-request: refused: ${reason}`);
    return { status: "refused", reason, reply };
  };

  if (!(await canWrite(github, repo, comment.user?.login))) return refused("you need write access to this repository to request a fix");
  const { data: pull } = await github.request("GET", `/repos/${repo}/pulls/${number}`);
  if (pull.state !== "open") return refused("the pull request is not open");
  if (pull.head?.repo?.full_name !== repo) return refused("fixes are not made for pull requests from forks");
  if (isBot(pull.user)) return refused("fixes are not made for pull requests opened by bots");

  const valid = review ? command.kind === "finding" : command.kind === "summary" || command.kind === "check";
  if (!valid) return refused(usageLine(botLogin).replace(/\.$/, ""));

  let found;
  if (command.kind === "finding") found = await lineFinding({ github, repo, pull, comment, botLogin });
  else if (command.kind === "summary") found = await summaryFinding({ github, repo, pull, number, botLogin, index: command.index });
  else found = await failedCheck({ github, repo, pull, jobId: (command as { checkRunId: number }).checkRunId });
  if (found.reason) return refused(found.reason);

  let settings;
  try {
    const base = await configAt(github, repo, pull.base.sha, configPath);
    settings = { ...base.fix_issues, max_usd: null, max_usd_per_issue: null };
  } catch (error) {
    if ((error as { status?: number } | null)?.status) throw error;
    return refused(`the config at the base commit could not be used: ${plainLine((error as Error).message, 200)}`);
  }
  if (!settings.test_commands.length) return refused("fix_issues.test_commands is not set in the config at the base commit");

  const request = {
    version: 1, repo, pull: number, requester: comment.user!.login!, comment: { kind: review ? "review" : "issue", id: comment.id! }, reply,
    head: { ref: pull.head.ref!, sha: pull.head.sha }, base: { ref: pull.base.ref!, sha: pull.base.sha }, settings, source: found.source!,
  };
  const problems = requestProblems(request);
  if (problems.length) return refused(`the request cannot be used: ${plainLine(problems.slice(0, 3).join(", "), 300)}`);
  return { status: "accepted", reply, request };
}

// Fix

const fence = (text: string) => {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
};

/** The one item the fix stage works on. Everything in it is text from a finding or a log, and sits in the untrusted section. */
export function requestIssue(request: FixRequest) {
  const { source } = request;
  const label = { finding: "Review finding", summary: "Summary finding", check: "Failed check" }[source.kind];
  const head = [
    `${label}: ${oneLine(source.title, LIMITS.title)}`, "",
    ...source.paths.map((path) => `File: \`${path}${source.line ? `:${source.line}` : ""}\``),
    ...(source.details ? ["", modelText(source.details)] : []),
  ].join("\n");
  let body = head;
  if (source.log) {
    const log = modelText(source.log);
    const marks = fence(log);
    const room = Math.max(0, PROMPT_BODY_CHARS - head.length - 2 * marks.length - 60);
    body = `${head}\n\nEnd of the log of the failed check:\n${marks}\n${log.slice(-room)}\n${marks}`;
  }
  return { number: request.pull, title: oneLine(source.title, LIMITS.title), body, kind: "request" };
}

export function requestBranch(request: FixRequest) {
  return `fix/pr-${request.pull}-${request.source.kind}-${request.source.key}-${request.head.sha.slice(0, 7)}`;
}

// Publish

function postReply(github: RequestGitHub, reply: RequestReply, text: string) {
  const body = `${text}\n\n${FIX_REQUEST_MARKER}`;
  return reply.kind === "review" ? github.replyToReviewComment(reply.pull, reply.commentId!, body) : github.comment(reply.pull, body);
}

const refusalText = (reason: unknown) => `Code Hawk did not make a fix: ${plainLine(reason, 500).replace(/\.$/, "")}. No code was changed.`;

function sourceLine(source: RequestSource) {
  if (source.kind === "check") return `Check \`${plainLine(source.check!.name, 80)}\` (run ${source.check!.jobId})`;
  return `Finding: ${oneLine(source.title, 80)} at \`${plainLine(source.paths[0], 300)}:${source.line}\``;
}

function pullBody(request: FixRequest, result: FixResult) {
  return defang([
    FIX_REQUEST_MARKER, "",
    "Commits end with `[skip ci]` so repository CI does not run model-written code with its secrets until a person pushes a commit to the branch.", "",
    `Fix requested by \`${request.requester}\` on #${request.pull} at \`${request.head.sha.slice(0, 7)}\`.`, "",
    sourceLine(request.source), "",
    oneLine(result.summary, 300), "",
    `Test files: ${result.testFiles.map((f: unknown) => `\`${plainLine(f, 300)}\``).join(", ")}`, "",
    ...result.commands.map((c: unknown) => `Before the fix \`${plainLine(c, 1000)}\` failed. After the fix it passed.`), "",
    `Model spend $${result.spent.toFixed(4)}.`, "",
    `A person merges this pull request into \`${request.head.ref}\`. The bot never merges.`,
  ].join("\n"));
}

const safeReason = (error: unknown) => ((error as { status?: number } | null)?.status ? `GitHub answered ${(error as { status: number }).status}` : "an unexpected error");

/**
 * Turns a resolved request and its fix record into one draft pull request into the pull request's head branch, or an
 * explanation. Every check runs before the first write, and nothing here updates or deletes a ref, reviews or merges.
 */
export async function publishRequest({ github, repo, resolved, record, botLogin, now = new Date(), log = () => {}, configPath = DEFAULT_CONFIG_PATH }: { github: RequestGitHub; repo: string; resolved: unknown; record: unknown; botLogin: string | undefined; now?: Date; log?: (message: string) => void; configPath?: string }): Promise<PublishOutcome> {
  void now;
  if ((resolved as ResolvedRequest | null)?.status === "ignored") return { status: "ignored" };
  const tell = async (reply: RequestReply | null | undefined, text: string) => {
    if (!reply) return;
    try {
      await postReply(github, reply, text);
    } catch (error) {
      log(`fix-request: the reply could not be posted: ${(error as Error | null)?.message}`);
    }
  };
  const refuse = async (reply: RequestReply | null | undefined, reason: unknown) => {
    await tell(reply, refusalText(reason));
    return { status: "refused", reason };
  };
  if ((resolved as ResolvedRequest | null)?.status !== "accepted") return refuse((resolved as ResolvedRequest | null)?.reply, (resolved as ResolvedRequest | null)?.reason ?? "the request was not accepted");

  const request = (resolved as ResolvedRequest).request!;
  const bad = requestProblems(request);
  if (bad.length || request.repo !== repo) {
    log(`fix-request: the request is not usable: ${bad.slice(0, 3).join(", ")}`);
    return refuse((resolved as ResolvedRequest).reply, "the fix record does not match the request");
  }
  const reply = request.reply;
  if (record === null || (recordProblems(record).length === 0 && (record as FixRecord).results.length === 0)) return refuse(reply, "the fix job did not finish");
  const result = (record as FixRecord | null)?.results?.[0]!;
  if (recordProblems(record).length || (record as FixRecord).repo !== repo || (record as FixRecord).base.sha !== request.head.sha || (record as FixRecord).base.branch !== request.head.ref ||
    (record as FixRecord).results.length !== 1 || result.number !== request.pull) {
    return refuse(reply, "the fix record does not match the request");
  }

  const base = `/repos/${repo}`;
  if (!(await canWrite(github, repo, request.requester))) return refuse(reply, "you need write access to this repository to request a fix");
  let live;
  try {
    ({ data: live } = await github.request("GET", `${base}/${request.comment.kind === "review" ? "pulls" : "issues"}/comments/${request.comment.id}`));
  } catch (error) {
    if ((error as { status?: number } | null)?.status !== 404) throw error;
    live = null;
  }
  const command = parseFixCommand(live?.body, botLogin);
  const same = live?.user?.login === request.requester && command && ({
    finding: command.kind === "finding",
    summary: command.kind === "summary" && String(command.index) === request.source.key,
    check: command.kind === "check" && String(command.checkRunId) === request.source.key,
  })[request.source.kind];
  if (!same) return refuse(reply, "the request comment changed or was deleted");
  const { data: pull } = await github.request("GET", `${base}/pulls/${request.pull}`);
  if (pull.state !== "open" || pull.head?.repo?.full_name !== repo) return refuse(reply, "the pull request is not open or no longer comes from this repository");
  if (isBot(pull.user)) return refuse(reply, "fixes are not made for pull requests opened by bots");
  if (pull.head.sha !== request.head.sha) return refuse(reply, `the pull request moved on to ${String(pull.head.sha).slice(0, 7)}, ask again on the new commit`);
  if (pull.base?.repo?.full_name !== repo || pull.base.ref !== request.base.ref) return refuse(reply, "the pull request base changed, ask again");
  const baseConfig = await configAt(github, repo, request.base.sha, configPath);
  const withoutCaps = ({ max_usd: _cap, max_usd_per_issue: _issueCap, ...rest }: FixSettings) => rest;
  if (!isDeepStrictEqual(baseConfig.fix_issues, withoutCaps(request.settings))) return refuse(reply, "the request record does not match the trusted settings");

  if (result.status === "failed") {
    const reason = result.reason || "no reason was recorded";
    await tell(reply, refusalText(reason));
    return { status: "failed", reason };
  }
  const failed = async (reason: string) => {
    await tell(reply, refusalText(reason));
    return { status: "failed", reason };
  };
  const branch = requestBranch(request);
  let refCreated = false;
  try {
    const headline = defang(oneLine(result.summary, 72));
    const made = await buildFixCommit({
      github, repo, parent: request.head.sha, diff: result.diff, message: `fix(pr-${request.pull}): ${headline}\n\nRequested on #${request.pull}\n\n[skip ci]`,
      settings: request.settings, branch: request.head.ref,
    });
    if (made.problem) return failed(made.problem);
    try {
      await github.request("POST", `${base}/git/refs`, { ref: `refs/heads/${branch}`, sha: made.sha });
      refCreated = true;
    } catch (error) {
      if ((error as { status?: number } | null)?.status !== 422) throw error;
      return refuse(reply, `branch ${branch} already exists, close its pull request or delete it to ask again`);
    }
    const pullRequest = await github.createPull({
      title: `Code Hawk fix for #${request.pull}: ${draftTitleSummary(result.summary)}`, head: branch, base: request.head.ref, draft: true,
      body: pullBody(request, result),
    });
    await tell(reply, `Code Hawk opened draft #${pullRequest.number} with a fix and a test that failed before it and passed after it. A person reviews and merges it.`);
    return { status: "opened", pull: { number: pullRequest.number, url: pullRequest.url } };
  } catch (error) {
    log(`fix-request: publishing failed: ${(error as Error | null)?.message}`);
    if (refCreated) {
      const reason = `Code Hawk created branch ${branch} but could not open its pull request: ${safeReason(error)}. Close or delete the branch to ask again.`;
      await tell(reply, reason);
      return { status: "failed", reason: `the pull request could not be opened: ${safeReason(error)}` };
    }
    return failed("publishing the fix failed");
  }
}

// Entrypoint

const folderOf = (env: NodeJS.ProcessEnv) => join(env.RUNNER_TEMP || tmpdir(), "codehawk-fix-request");

function output(env: NodeJS.ProcessEnv, name: string, value: string) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function readEnvelope(file: PathOrFileDescriptor) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`the request is not usable: ${(error as Error).message}`);
  }
}

export async function main(argv = process.argv.slice(2), env = process.env, deps: Dependencies = {}) {
  const stage = argv[0];
  if (!["resolve", "fix", "publish"].includes(stage!) || argv.length !== 1) throw new Error("usage: fix-request.mjs resolve|fix|publish");
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  const log = (line: string) => console.log(line);
  const folder = folderOf(env);
  const requestFile = join(folder, "request.json");
  const recordFile = join(folder, "fixes.json");
  const configPath = env.CODEHAWK_CONFIG || DEFAULT_CONFIG_PATH;
  const client = () => deps.github ?? createGitHub({ repo, token: env.GITHUB_TOKEN, fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }) });

  if (stage === "resolve") {
    const botLogin = env.BOT_LOGIN;
    if (!botLogin) throw new Error("BOT_LOGIN is required");
    const event = (env.GITHUB_EVENT_NAME === "issue_comment" || env.GITHUB_EVENT_NAME === "pull_request_review_comment" ? CommentEventSchema : PullRequestEventSchema).parse(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")));
    let resolved = await resolveRequest({ github: client(), repo, eventName: env.GITHUB_EVENT_NAME, event, botLogin, configPath, log });
    let settingsOutput: string | undefined;
    if (resolved.status === "accepted") {
      try {
        // Resolve reads trusted settings. Route selection and key checks happen in fix.
        const setup = await readSettings({ github: client(), repo, path: configPath });
        settingsOutput = JSON.stringify(setup.settings);
        resolved = { ...resolved, settingsBranch: setup.branch, request: { ...resolved.request!, settings: { ...resolved.request!.settings,
          max_usd: capFor(setup.settings, "fix_issues"), max_usd_per_issue: capFor(setup.settings, "fix_issues_per_issue") } } };
      } catch (error) {
        if (!(error instanceof SetupError)) throw error;
        const { body, result } = reportProblem(error, env, configPath, undefined, undefined, "fix_issues");
        mkdirSync(folder, { recursive: true });
        writeFileSync(requestFile, JSON.stringify({ ...resolved, ...result, body }));
        output(env, "accepted", "false"); output(env, "post", "true");
        return result;
      }
    }
    if (resolved.status !== "ignored") {
      mkdirSync(folder, { recursive: true });
      writeFileSync(requestFile, JSON.stringify({ settingsBranch: resolved.settingsBranch, status: resolved.status, reason: resolved.reason ?? "", reply: resolved.reply ?? null, request: resolved.request ?? null }));
    }
    output(env, "accepted", String(resolved.status === "accepted"));
    output(env, "post", String(resolved.status !== "ignored"));
    if (resolved.status === "accepted") { output(env, "head_sha", resolved.request!.head.sha); output(env, "settings", settingsOutput!); }
    log(`fix-request: ${resolved.status}${resolved.reason ? `: ${resolved.reason}` : ""}`);
    return;
  }

  if (stage === "fix") {
    const envelope = readEnvelope(requestFile);
    const request = envelope?.request;
    const bad = envelope?.status === "accepted" ? requestProblems(request) : ["the request was not accepted"];
    if (!bad.length && request.repo !== repo) bad.push("the request is for another repository");
    if (bad.length) throw new Error(`the request is not usable: ${bad.slice(0, 5).join(", ")}`);
    const cwd = deps.cwd ?? process.cwd();
    const head = deps.head ? deps.head() : execFileSync("git", ["rev-parse", "HEAD"], { cwd, env: childEnv(env), encoding: "utf8" }).trim();
    if (head !== request.head.sha) throw new Error("the checkout is not the requested commit");
    const exec = deps.exec ?? createSandboxRunner({ image: env.CODEHAWK_TEST_IMAGE });
    let setup: Setup | undefined;
    let reportedSpend: { cap: number | null; spent(): number } | undefined;
    const monitors: ReturnType<typeof monitorInference>[] = [];
    try {
      let raw: unknown;
      try { raw = JSON.parse(env.CODEHAWK_SETTINGS ?? "{}"); } catch { throw new SetupError("invalid_settings", { field: "" }); }
      let settings: Settings;
      try { settings = parseSettings(raw); } catch (error) { if (error instanceof SettingsError) throw new SetupError("invalid_settings", { field: error.path }); throw error; }
      setup = setupFromSettings(settings, env, envelope.settingsBranch ?? "main");
      await checkSetup({ setup, roles: ["fix_issues"] });
      const resolvedSetup = setup;
      const name = repo.split("/")[1];
      const makeGateway = deps.makeGateway ?? ((spend) => {
        const monitored = monitorInference(createInference({ config: resolvedSetup.inference, metadata: { source: "codehawk", job: "fix-request", repo: name }, spend, env }), resolvedSetup);
        monitors.push(monitored); return monitored.client;
      });
      mkdirSync(folder, { recursive: true });
      const record = await runFixStage({
        issues: [requestIssue(request)], settings: { ...request.settings, max_usd: capFor(setup.settings, "fix_issues"), max_usd_per_issue: capFor(setup.settings, "fix_issues_per_issue") }, tree: deps.tree ?? workingTree(cwd), exec, env, cwd, repo,
        base: { branch: request.head.ref, sha: request.head.sha }, makeGateway, log, onRecord: (r) => writeFileSync(recordFile, JSON.stringify(r)),
      });
      reportedSpend = { cap: record.cap, spent: () => record.spent };
      const problem = monitors.map((m) => m.problem()).find(Boolean);
      if (problem) throw problem;
      reportSpend({ cap: record.cap, spent: () => record.spent }, env);
      log(`fix-request: ${record.results[0]?.status ?? "no result"}, spent $${record.spent.toFixed(4)}${record.cap === null ? " (uncapped)" : ` of the $${record.cap} cap`}`);
      return;
    } catch (error) {
      if (!(error instanceof SetupError)) throw error;
      const { body, result } = reportProblem(error, env, configPath, setup, reportedSpend, "fix_issues");
      mkdirSync(folder, { recursive: true });
      writeFileSync(recordFile, JSON.stringify({ ...result, body }));
      return result;
    }
  }

  const botLogin = env.BOT_LOGIN;
  if (!env.APP_BOT_LOGIN || env.APP_BOT_LOGIN !== botLogin) throw new Error("the App token belongs to another bot than BOT_LOGIN");
  const resolved = readEnvelope(requestFile);
  let record = null;
  if (existsSync(recordFile)) {
    try {
      record = JSON.parse(readFileSync(recordFile, "utf8"));
    } catch {
      record = { invalid: true };
    }
  }
  const problem = [resolved, record].find((value) => value && "setupProblem" in value && typeof value.body === "string");
  if (problem) {
    const pull = resolved?.request?.pull ?? resolved?.reply?.pull;
    if (pull) await reportSetup({ github: setupComments(client(), repo), repo, pull, botLogin: botLogin!, body: problem.body });
    setupSummary(problem.body, { append: (text) => { if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text); } });
    reportSpend({ cap: resolved?.request?.settings.max_usd ?? null, spent: () => 0 }, env);
    return { setupProblem: problem.setupProblem };
  }
  const out = await publishRequest({ github: client(), repo, resolved, record, botLogin, configPath, log });
  log(`fix-request: ${out.status}${out.reason ? `: ${out.reason}` : ""}`);
}
