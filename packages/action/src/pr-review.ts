import { PullRequestEventSchema, CommentEventSchema } from "@codehawk/shared";
import type { Finding } from "./findings.ts";
import type { GitHub, ReviewComment } from "./github.ts";
import type { GatewayClient, Spend } from "./gateway.ts";
import type { HandWritten, ReviewedFile } from "./pr-diff.ts";
import type { AreaRule } from "./area-rules.ts";
import type { ReviewMemory, ReviewDecision, DecisionEffect } from "./review-memory.ts";
import type { PullInfo, PullReader } from "./pr-review-api.ts";
import type { RepositoryContext, RepositoryReader } from "./pr-context.ts";
import type { RelatedContext } from "./related-context.ts";
import type { CommentEvent } from "./pr-reply.ts";
interface PreparedFile extends ReviewedFile { added: Set<number | null>; note?: string | null }
type ReviewedResult = Partial<PreparedFile> & { reason?: string; earlier?: boolean };
export interface ReviewOptions { github: GitHub; gateway: GatewayClient; spend: Spend; repo: string; pull: number; commitId: string; botLogin: string; inputTokens?: number; outputTokens?: number; baseBranches?: string[]; skipPaths?: string[]; handWritten?: HandWritten | null; areaRules?: AreaRule[]; ruleChars?: number; since?: string | null | undefined; repository?: RepositoryReader | null; contextTokens?: number; contextFiles?: number; contextExcludePaths?: string[]; relatedRepositories?: string[]; relatedGithub?: GitHub | null; memory?: ReviewMemory; system?: string; log?: (message: string) => void }
export type ReviewOutcome = Awaited<ReturnType<typeof reviewPull>>;
import { ownBotLogin, hasMarker } from "./github.ts";
import { readFile } from "node:fs/promises";
import { createSpend, SpendCapError, GatewayError } from "./gateway.ts";
import { capFor, resolveSetup, checkSetup, SetupError, reportSetup, reportProblem, reportSpend, monitorInference, settingsEditNote, settingsPending, reportSettingsPending, type Setup } from "./settings.ts";
import { createInference } from "./inference.ts";
import { parseFindings, findingProblems, fingerprint, normalisePath } from "./findings.ts";
import { blobUrl, createGitHub, fingerprintMarker, defang, modelText } from "./github.ts";
import { chunkFiles, reviewFile, skipFile, parsePatch } from "./pr-diff.ts";
import { createPullReader } from "./pr-review-api.ts";
import { issueTitlesFor, boundedTitles, titleHistoryPrompt } from "./title-history.ts";
import { systemPrompt, withRelatedEvidence, withReviewMemory, CHUNK_PREFIX } from "./pr-review-prompt.ts";
import { loadAreaRules, rulesFor, rulesPrompt, contextUsedLine } from "./area-rules.ts";
import { buildReviewMemory, decisionEffectProblems, decisionEffects, loadReviewMemory, reviewMemoryPrompt, REVIEW_MEMORY_TOKENS } from "./review-memory.ts";
import { postSummary, summaryState, SUMMARY_MARKER } from "./pr-summary.ts";
import { replyToComment, skipReason } from "./pr-reply.ts";
import { DEFAULTS, DEFAULT_CONFIG_PATH, loadConfig } from "./config.ts";
import { buildRepositoryContext, gitRepositoryReader, repositoryContextPrompt } from "./pr-context.ts";
import { loadRelatedContext, relatedContextPrompt, relatedEvidence, RELATED_CONTEXT_TOKENS } from "./related-context.ts";

export const DEFAULT_MAX_USD: number | null = null;
export const INPUT_TOKEN_BUDGET = DEFAULTS.pr_review.input_tokens;
export const OUTPUT_TOKENS = DEFAULTS.pr_review.output_tokens;
export const MAX_COMMENTS = 50;

const singleLine = (text: unknown, limit: number) => modelText(text).replace(/codehawk:fp=[0-9a-f]+/g, "").replace(/\s+/g, " ").trim().slice(0, limit);

export const REPLY_NOTE = "Reply by design, won't fix or not a bug, or give this a thumbs down, and it will not come back.";

const MAX_SUGGESTION_LINES = 10;
const MAX_SUGGESTION_CHARS = 2000;

/** The finding's suggested replacement when it is a short run of added lines holding the finding's line, else null. */
export function suggestionFor(finding: Pick<Finding, "suggestion" | "line">, addedLines: Set<number | null> | undefined) {
  const fix = finding.suggestion;
  if (!fix || !addedLines) return null;
  const { start_line: start, end_line: end, code } = fix;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start > finding.line || finding.line > end || end - start >= MAX_SUGGESTION_LINES) return null;
  for (let line = start; line <= end; line++) if (!addedLines.has(line)) return null;
  if (typeof code !== "string" || code.length > MAX_SUGGESTION_CHARS || code.split("\n").length > MAX_SUGGESTION_LINES) return null;
  if (/```|<!--|-->|\r/.test(code) || defang(code) !== code) return null;
  return { startLine: start, endLine: end, code };
}

export function reviewComment(finding: Finding, { repo, sha, suggestion }: { repo?: string; sha?: string; suggestion?: ReturnType<typeof suggestionFor> } = {}) {
  const kind = finding.kind === "security" ? "Security" : "Bug";
  const context = finding.rule && repo && sha ? `${contextUsedLine(repo, sha, finding.rule)}\n\n` : "";
  const related = finding.related_evidence?.sha ? `**Related evidence:** ${finding.related_evidence.repository} at \`${String(finding.related_evidence.file).replace(/`/g, "")}:${finding.related_evidence.line}\` ([source](${blobUrl(finding.related_evidence.repository, finding.related_evidence.sha, finding.related_evidence.file, finding.related_evidence.line)}))\n\n` : "";
  const fix = suggestion ? `\`\`\`suggestion\n${suggestion.code}\n\`\`\`\n\n` : "";
  return defang(`${kind}: [${finding.severity}] ${singleLine(finding.title, 120)}\n\n${singleLine(finding.failing_case, 450)}\n\n${fix}${related}${context}${REPLY_NOTE}\n\n${fingerprintMarker(fingerprint(finding))}`);
}

/** The lines added between `since` and `head`, per file, or the reason a full review is needed instead. */
async function sinceCompare(reader: PullReader, since: string, head: string) {
  const compared = await reader.compare(since, head);
  if (!compared) return { reason: "the last reviewed commit is not available" };
  if (compared.status === "identical") return { identical: true };
  const files = compared.files ?? [];
  if (compared.status !== "ahead") return { reason: `history is ${compared.status}` };
  if (files.length >= 300) return { reason: "300 or more files changed" };
  const added = new Map();
  for (const file of files) {
    if (typeof file.patch !== "string") return { reason: `no patch for ${JSON.stringify(file.filename)}` };
    try {
      added.set(file.filename, new Set(parsePatch(file.patch).filter((r) => r.kind === "+").map((r) => r.line)));
    } catch {
      return { reason: `unreadable patch for ${JSON.stringify(file.filename)}` };
    }
  }
  return { added };
}

/** A reviewed file cut down to the lines that are also added since the last review. Other added lines stay as context. */
function onlyNewLines(reviewed: PreparedFile, fresh: Set<number | null> | undefined): ReviewedResult {
  const added = new Set([...reviewed.added].filter((line) => fresh?.has(line)));
  if (!added.size) return { reason: "unchanged since the last review", earlier: true };
  return { ...reviewed, added, records: reviewed.records.map((r) => (r.kind === "+" && !added.has(r.line) ? { ...r, kind: " " } : r)) };
}

/** An empty `baseBranches` list takes any base the caller's workflow runs on. */
function eligible(pull: PullInfo, repo: string, baseBranches: string[]) {
  return !pull.draft && pull.state === "open" && pull.user?.type !== "Bot" &&
    !/\[bot\]$/i.test(pull.user?.login ?? "") && pull.head?.repo?.full_name === repo &&
    (!baseBranches.length || baseBranches.includes(pull.base?.ref!));
}

export async function reviewPull({ github, gateway, spend, repo, pull, commitId, botLogin,
  inputTokens = INPUT_TOKEN_BUDGET, outputTokens = OUTPUT_TOKENS,
  baseBranches = [], skipPaths = [], handWritten = null,
  areaRules = [], ruleChars = DEFAULTS.pr_review.rule_chars, since = null,
  repository = null, contextTokens = DEFAULTS.pr_review.context_tokens, contextFiles = DEFAULTS.pr_review.context_files,
  contextExcludePaths = DEFAULTS.pr_review.context_exclude_paths, relatedRepositories = DEFAULTS.pr_review.related_repositories, relatedGithub = null,
  memory = buildReviewMemory([]), system = systemPrompt(), log = console.log }: ReviewOptions) {
  const reviewer = gateway.forRole?.("pr_review") ?? gateway;
  let reviewSystem = relatedRepositories.length ? withRelatedEvidence(system) : system;
  const memorySystem = memory.decisions.length ? withReviewMemory(reviewSystem) : reviewSystem;
  const memoryChars = Math.min(REVIEW_MEMORY_TOKENS * 3, Math.max(0, inputTokens * 3 - memorySystem.length - CHUNK_PREFIX.length - 2600));
  const promptMemory = buildReviewMemory(memory.decisions, memory.sourceIncomplete ?? [], memoryChars);
  const memoryText = reviewMemoryPrompt(promptMemory);
  if (memoryText) reviewSystem = withReviewMemory(reviewSystem);
  let wholePatches: { file: string; patch: string }[] = [];
  let posted = 0, capReached = false, limitReached = false, failedChunks = 0, suppressed = 0, skipped = false, stale = false, incremental = false, unchanged = false;
  const fileReasons: { file: string; reason: string | null; earlier?: boolean }[] = [], reviewedPatches: { file: string; patch?: string | null | undefined }[] = [];
  let context: RepositoryContext = { sha: null, files: [], incomplete: ["repository context was not requested"], scannedFiles: 0 };
  let relatedContext: RelatedContext = { repositories: [], files: [], incomplete: [] };
  let postedFindings: Finding[] = [];
  const appliedDecisions: DecisionEffect[] = [];
  const addDecision = (decision: ReviewDecision, effect: string) => {
    if (!appliedDecisions.some((item) => item.decision.id === decision.id && item.effect === effect)) appliedDecisions.push({ decision, effect });
  };
  const outcome = () => ({ posted, capReached, limitReached, since: incremental ? since : null, failedChunks, suppressed, skipped, stale, findings: postedFindings,
    files: fileReasons, patches: reviewedPatches, wholePatches, context, relatedContext, reviewMemory: memory, decisionEffects: appliedDecisions, incremental, unchanged });
  try {
    if (!botLogin?.endsWith("[bot]")) throw new Error("the posting App bot login is required for deduplication");
    const reader = createPullReader(github, repo);
    const snapshot = await reader.pull(pull);
    context.sha = snapshot.base?.sha ?? null;
    if (!eligible(snapshot, repo, baseBranches) || snapshot.head.sha !== commitId) {
      log("pr-review: skipped fork, draft, bot, closed, unsupported base or superseded event");
      skipped = true;
      return outcome();
    }
    let sinceAdded = null;
    if (/^[0-9a-f]{40}$/.test(since ?? "")) {
      incremental = true;
      if (since === snapshot.head.sha) {
        log(`pr-review: nothing new since ${since!.slice(0, 7)}`);
        unchanged = true;
        return outcome();
      }
      const compared = await sinceCompare(reader, since!, snapshot.head.sha);
      if (compared.reason) {
        incremental = false;
        log(`pr-review: full review: ${compared.reason}`);
      } else if (compared.identical) {
        log(`pr-review: nothing new since ${since!.slice(0, 7)}`);
        unchanged = true;
        return outcome();
      } else sinceAdded = compared.added;
    }
    const files = await reader.files(pull);
    // The summary describes the whole pull request, whatever range the line review reads (#38).
    wholePatches = files.filter((file) => !skipFile(file, { skipPaths })).map((file) => ({ file: file.filename, patch: String(file.patch ?? "") }));
    if (files.length !== snapshot.changed_files) throw new Error("PR file list is incomplete or changed");
    const { fingerprints: known, titles: priorTitles } = await reader.known(pull, botLogin);
    const selected: PreparedFile[] = [];
    for (const file of files) {
      let reason: string | null | undefined = skipFile(file, { skipPaths }), earlier = false;
      if (!reason) {
        const content = await reader.source(file);
        reason = content.reason;
        if (!reason) {
          let reviewed: ReviewedResult = reviewFile(file, content.source!, { skipPaths, handWritten });
          if (!reviewed.reason && sinceAdded) reviewed = onlyNewLines(reviewed as PreparedFile, sinceAdded.get(file.filename));
          reason = reviewed.reason;
          earlier = Boolean(reviewed.earlier);
          if (!reason) {
            selected.push(reviewed as PreparedFile);
            if (reviewed.note) log(`pr-review: ${JSON.stringify(file.filename)}: ${reviewed.note}`);
          }
        }
      }
      fileReasons.push({ file: file.filename, reason: reason ?? null, ...(earlier ? { earlier: true } : {}) });
      if (reason) log(`pr-review: skipped ${JSON.stringify(file.filename)}: ${reason}`);
      else reviewedPatches.push({ file: file.filename, patch: file.patch });
    }
    if (!selected.length) return outcome();
    const scope = selected.map((entry) => entry.file);
    const issueTitles = issueTitlesFor(await github.listIssuesWithLabel(), scope);
    const titles = boundedTitles([...priorTitles.filter((entry) => scope.includes(entry.file)), ...issueTitles]);
    const overhead = reviewSystem.length + CHUNK_PREFIX.length + 100;
    const historyChars = Math.min(titleHistoryPrompt(titles).length, Math.max(0, inputTokens * 3 - overhead - memoryText.length - 2000));
    const ruleReserve = areaRules.length ? Math.min(ruleChars, Math.max(0, inputTokens * 3 - overhead - memoryText.length - historyChars - 2000)) : 0;
    const contextRoom = Math.max(0, inputTokens * 3 - overhead - historyChars - ruleReserve - memoryText.length - 2500);
    const relatedChars = relatedRepositories.length ? Math.min(RELATED_CONTEXT_TOKENS * 3, contextRoom) : 0;
    let contextText = "";
    if (repository) {
      const contextChars = Math.min(contextTokens * 3, Math.max(0, contextRoom - relatedChars));
      context = buildRepositoryContext({ repository, sha: snapshot.base.sha, changed: selected, maxChars: contextChars,
        maxFiles: contextFiles, excludePaths: [...skipPaths, ...contextExcludePaths] });
      contextText = repositoryContextPrompt(context);
      if (context.incomplete.length) log(`pr-review: repository context is partial: ${context.incomplete.join("; ")}`);
    }
    let relatedText = "";
    if (relatedRepositories.length) {
      relatedContext = relatedGithub
        ? await loadRelatedContext({ github: relatedGithub, currentRepository: repo, currentPrivate: snapshot.base?.repo?.private === true, repositories: relatedRepositories, changed: selected,
          excludePaths: [...skipPaths, ...contextExcludePaths], maxChars: relatedChars })
        : { repositories: relatedRepositories.map((requested) => ({ requested, status: "unavailable", incomplete: ["the related repository token is unavailable"] })),
          files: [], incomplete: ["the related repository token is unavailable"] };
      relatedText = relatedContextPrompt(relatedContext);
      if (relatedContext.incomplete.length) log(`pr-review: related repository context is partial: ${relatedContext.incomplete.join("; ")}`);
    }
    let chars = inputTokens * 3 - overhead - historyChars - ruleReserve - contextText.length - relatedText.length - memoryText.length;
    if (chars < 2000 && contextText) {
      context = { ...context, files: [], incomplete: [...context.incomplete, "repository files were omitted to preserve the review prompt budget"] };
      contextText = repositoryContextPrompt(context);
      chars = inputTokens * 3 - overhead - historyChars - ruleReserve - contextText.length - relatedText.length - memoryText.length;
    }
    if (chars < 2000 && relatedText) {
      relatedContext = { ...relatedContext, files: [], incomplete: [...relatedContext.incomplete, "related files were omitted to preserve the review prompt budget"] };
      relatedText = relatedContextPrompt(relatedContext);
      chars = inputTokens * 3 - overhead - historyChars - ruleReserve - contextText.length - relatedText.length - memoryText.length;
    }
    const chunks = chunkFiles(selected, chars);
    const comments: (ReviewComment & { finding: Finding })[] = [];
    for (const [index, chunk] of chunks.entries()) {
      const paths = new Set(chunk.map((entry) => entry.file));
      const history = titleHistoryPrompt(titles.filter((entry) => paths.has(entry.file)), historyChars);
      const given = rulesFor([...paths], areaRules);
      const rules = rulesPrompt(given, ruleReserve);
      const givenPaths = new Set(rules ? given.map((rule) => rule.path) : []);
      let result;
      try {
        result = await reviewer.completeJson({ system: reviewSystem,
          prompt: CHUNK_PREFIX + JSON.stringify(chunk) + history + rules + contextText + relatedText + memoryText, maxTokens: outputTokens,
          validate: (value) => [...findingProblems(value), ...decisionEffectProblems(value, promptMemory)] });
      } catch (error) {
        if (error instanceof SpendCapError) {
          capReached = true;
          log("pr-review: spend cap reached, remaining chunks skipped");
          break;
        }
        if (!(error instanceof GatewayError)) throw error;
        failedChunks++;
        log(`pr-review: chunk ${index + 1} failed: ${error.message}`);
        continue;
      }
      const modelEffects = decisionEffects(result.value, promptMemory);
      const commentsBefore = comments.length;
      const allowed = new Map(chunk.map((entry) => [entry.file, new Set(entry.added_lines)]));
      // A file can span units in one chunk. Preserve the union of their actual added lines.
      for (const entry of chunk) for (const line of entry.added_lines) allowed.get(entry.file)!.add(line);
      for (const finding of parseFindings(result.value).findings) {
        const path = normalisePath(finding.file).path;
        if (!allowed.get(path)?.has(finding.line) || finding.severity === "theoretical") {
          log("pr-review: dropped finding outside the added lines or without a concrete fault");
          continue;
        }
        const related = relatedEvidence(finding, relatedContext);
        if (related === false) {
          log("pr-review: dropped finding with related evidence outside the supplied context");
          continue;
        }
        const proved = related ? { ...finding, related_evidence: related } : finding;
        const fp = fingerprint(proved);
        if (known.has(fp)) continue;
        known.add(fp);
        const dismissed = memory.dismissed.get(fp);
        if (dismissed) {
          suppressed++;
          addDecision(dismissed, "suppressed");
          log("pr-review: dropped a finding answered on an earlier pull request");
          continue;
        }
        const cited = givenPaths.has(proved.rule!) ? proved : { ...proved, rule: undefined };
        const suggestion = suggestionFor(cited, allowed.get(path));
        comments.push({ path, line: suggestion?.endLine ?? finding.line, startLine: suggestion && suggestion.startLine < suggestion.endLine ? suggestion.startLine : undefined,
          finding: cited, body: reviewComment(cited, { repo, sha: snapshot.base.sha, suggestion }) });
        if (comments.length === MAX_COMMENTS) break;
      }
      for (const effect of modelEffects) {
        if (effect.effect === "suppressed" || comments.length > commentsBefore) addDecision(effect.decision, effect.effect);
      }
      if (comments.length === MAX_COMMENTS) { limitReached = true; log("pr-review: 50 comment limit reached, remaining chunks skipped"); break; }
    }
    if (comments.length || failedChunks) {
      const current = await reader.pull(pull);
      if (!eligible(current, repo, baseBranches) || current.head.sha !== commitId || current.base.sha !== snapshot.base.sha) {
        log("pr-review: PR changed during review, posting skipped");
        stale = true;
        return outcome();
      }
      const body = `${comments.length} finding${comments.length === 1 ? "" : "s"} on added lines.` +
        (capReached ? " The spend cap stopped the remaining review." : "") +
        (failedChunks ? ` ${failedChunks} chunk${failedChunks === 1 ? "" : "s"} could not be reviewed.` : "");
      await github.createReview({ pull, commitId, body, comments: comments.map(({ path, line, startLine, body: text }) => ({ path, line, startLine, body: text })) });
      posted = comments.length;
      postedFindings = comments.map((c) => c.finding);
    }
    return outcome();
  } finally {
    log(`pr-review: ${posted} comments, spend $${spend.spent().toFixed(4)} / ${spend.cap === null ? "uncapped" : `$${spend.cap.toFixed(2)}`}`);
  }
}

/** The whole PR review: area rules at the base sha, earlier answers, the review, then the one summary comment. */
export async function reviewAndSummarise({ areasDir = DEFAULTS.pr_review.areas_dir, ruleChars = DEFAULTS.pr_review.rule_chars, settingsPath, settingsBranch, ...options }: ReviewOptions & { areasDir?: string; settingsPath?: string; settingsBranch?: string }) {
  const { github, repo, pull, botLogin,
    inputTokens = INPUT_TOKEN_BUDGET, gateway, spend, commitId, log = console.log } = options;
  const info = await createPullReader(github, repo).pull(pull);
  const areaRules = ruleChars > 0 && info.base?.sha ? await loadAreaRules({ github, repo, sha: info.base.sha, dir: areasDir }) : [];
  const memory = options.memory ?? await loadReviewMemory({ github, repo, botLogin });
  const summary = (await github.listIssueComments(pull)).find((c) => c.user?.type === "Bot" && ownBotLogin(c.user.login, botLogin) && hasMarker(c.body, SUMMARY_MARKER));
  const since = options.since ?? (summary ? summaryState(summary.body)?.sha ?? null : null);
  const review = await reviewPull({ ...options, areaRules, ruleChars, memory, since });
  if (!review.skipped && !review.stale && !review.unchanged) {
    // Earlier findings still on current lines stay listed first, so numbers stay stable (#38).
    const open = await createPullReader(github, repo).open(pull, botLogin);
    const findings = [...open, ...review.findings.filter((f) => !open.some((o) => o.file === f.file && o.line === f.line && o.title === f.title))];
    await postSummary({ github, gateway, spend, repo, pull, commitId, botLogin, inputTokens,
      pullInfo: { title: info.title, body: info.body }, review: { ...review, findings, patches: review.wholePatches.length ? review.wholePatches : review.patches }, log,
      settingsNote: settingsPath && settingsBranch ? settingsEditNote(review.files.map((f) => f.file), settingsPath, settingsBranch) ?? undefined : undefined });
  }
  return review;
}

async function replyMain(env: NodeJS.ProcessEnv, event: CommentEvent) {
  const eventName = env.GITHUB_EVENT_NAME;
  const reason = skipReason(eventName, event, env.CODEHAWK_BOT_LOGIN);
  if (reason) {
    console.log(`pr-reply: skipped ${reason}`);
    return { replied: false };
  }
  const repo = env.GITHUB_REPOSITORY!, botLogin = env.CODEHAWK_BOT_LOGIN!;
  const path = env.CODEHAWK_CONFIG || DEFAULT_CONFIG_PATH;
  const github = createGitHub({ repo, token: env.GITHUB_TOKEN,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }) });
  const pull = event.issue?.number ?? event.pull_request?.number;
  let setup: Setup | undefined, spend: Spend | undefined;
  try {
    setup = await resolveSetup({ github, repo, path, env });
    spend = createSpend(capFor(setup.settings, "pr_reply"), { allowUncapped: true });
    await checkSetup({ setup, roles: ["pr_reply"] });
    await reportSetup({ github, repo, pull: pull!, botLogin, body: null });
    const settings = loadConfig(path).pr_review;
    const monitored = monitorInference(createInference({ config: setup.inference, env, spend,
      metadata: { source: "codehawk", job: "pr-reply", repo: repo.split("/")[1] } }), setup);
    const result = await replyToComment({ github, gateway: monitored.client, spend, repo, eventName, event, botLogin,
      maxReplies: settings.reply_max_per_pr, outputTokens: settings.reply_output_tokens });
    if (monitored.problem()) throw monitored.problem();
    reportSpend(spend, env);
    return result;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    if (error.kind === "no_settings" && await settingsPending({ github, repo, path, pull: pull! })) {
      await reportSettingsPending({ github, repo, pull: pull!, botLogin, env });
      return { replied: false, skipped: "settings_pending" };
    }
    const { body, result } = reportProblem(error, env, path, setup, spend, "pr_reply");
    await reportSetup({ github, repo, pull: pull!, botLogin, body });
    return result;
  }
}

export async function main(env = process.env) {
  const event = (env.GITHUB_EVENT_NAME === "issue_comment" || env.GITHUB_EVENT_NAME === "pull_request_review_comment" ? CommentEventSchema : PullRequestEventSchema).parse(JSON.parse(await readFile(env.GITHUB_EVENT_PATH!, "utf8")));
  if (env.GITHUB_EVENT_NAME === "issue_comment" || env.GITHUB_EVENT_NAME === "pull_request_review_comment") return replyMain(env, event as CommentEvent);
  const pr = event.pull_request;
  if (pr?.head?.repo?.full_name !== env.GITHUB_REPOSITORY) {
    console.log("pr-review: skipped fork PR, secrets are unavailable");
    return;
  }
  const path = env.CODEHAWK_CONFIG || DEFAULT_CONFIG_PATH;
  const repo = env.GITHUB_REPOSITORY!, botLogin = env.CODEHAWK_BOT_LOGIN!;
  const github = createGitHub({ repo, token: env.GITHUB_TOKEN,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }) });
  let setup: Setup | undefined, spend: Spend | undefined;
  try {
    setup = await resolveSetup({ github, repo, path, env });
    spend = createSpend(capFor(setup.settings, "pr_review"), { allowUncapped: true });
    await checkSetup({ setup, roles: ["pr_review", "pr_summary"] });
    await reportSetup({ github, repo, pull: pr!.number!, botLogin, body: null });
    const config = loadConfig(path);
    const settings = config.pr_review;
    const relatedGithub = settings.related_repositories.length && env.CODEHAWK_RELATED_TOKEN
      ? createGitHub({ repo, token: env.CODEHAWK_RELATED_TOKEN,
        fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }) }) : null;
    const monitored = monitorInference(createInference({ config: setup.inference, env, spend,
      metadata: { source: "codehawk", job: "pr-review", repo: repo.split("/")[1] } }), setup);
    const result = await reviewAndSummarise({ github, gateway: monitored.client, spend, repo, pull: pr!.number!,
      commitId: pr!.head!.sha!, botLogin, inputTokens: settings.input_tokens,
      outputTokens: settings.output_tokens, baseBranches: settings.base_branches,
      skipPaths: settings.skip_paths, handWritten: settings.hand_written_below,
      repository: gitRepositoryReader(), contextTokens: settings.context_tokens, contextFiles: settings.context_files,
      contextExcludePaths: settings.context_exclude_paths, relatedRepositories: settings.related_repositories, relatedGithub,
      areasDir: settings.areas_dir, ruleChars: settings.rule_chars, settingsPath: path, settingsBranch: setup.branch,
      system: systemPrompt({ project: config.project, stack: config.stack, rules: settings.rules }) });
    if (monitored.problem()) throw monitored.problem();
    reportSpend(spend, env);
    return result;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    if (error.kind === "no_settings" && await settingsPending({ github, repo, path, pull: pr!.number! })) {
      await reportSettingsPending({ github, repo, pull: pr!.number!, botLogin, env });
      return { skipped: "settings_pending" };
    }
    const { body, result } = reportProblem(error, env, path, setup, spend);
    await reportSetup({ github, repo, pull: pr!.number!, botLogin, body });
    return result;
  }
}
