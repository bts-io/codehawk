import type { Finding } from "./findings.ts";
import type { GatewayClient, Spend } from "./gateway.ts";
import type { GitHub } from "./github.ts";
import type { AreaReader, AreaContext } from "./weekly-context.ts";
import type { ConfirmAnswer, FindKind } from "./weekly-prompts.ts";
export type WeeklySettings = ReturnType<typeof weeklySettings>;
export interface FoundFinding { finding: Finding; related: string[]; foundBy: string; pass: string; foundByProfile?: string }
export interface WeeklyPass { kind: FindKind; batch: number; model?: string; profile?: string; findings: FoundFinding[]; error?: string; capped?: boolean }
export interface CheckedFinding extends FoundFinding { src: FoundFinding; checkedBy?: string | undefined; checkedByProfile?: string | undefined; reason?: string | undefined }
/** What the run covered: files reviewed now, reviewed by an earlier run and unchanged, still to review, and left out. */
export interface WeeklyCoverage { total: number; reviewedNow: number; earlier: number; pending: string[]; unreadable: Set<string>; excluded: number; resumedFrom: string | null }
export interface WeeklyOutcome { context: AreaContext; coverage: WeeklyCoverage; passes: WeeklyPass[]; confirmed: CheckedFinding[]; unconfirmed: CheckedFinding[]; dropped: CheckedFinding[]; unchecked: CheckedFinding[]; filing: Awaited<ReturnType<typeof fileFindings>> | null; summary: Awaited<ReturnType<GitHub["createIssue"]>> | null; body: string; title: string; failed: boolean }
interface ConfirmEntry { file: string; text: string | null; cited: boolean; block?: string; dropped?: boolean }
import { appendFileSync } from "node:fs";
import { fileFindings, issueFor } from "./file-findings.ts";
import { checkLocation, findingProblems, normalisePath, toFinding } from "./findings.ts";
import { createSpend, SpendCapError } from "./gateway.ts";
import { capFor, parseSettings, resolveSetup, checkSetup, SetupError, reportProblem, reportSpend, monitorInference, type Setup } from "./settings.ts";
import { createInference, IndependentConfirmationError } from "./inference.ts";
import { BOT_LABEL, createGitHub } from "./github.ts";
import { CHARS_PER_TOKEN, areaScope, buildAreaContext, gitAreaReader, numbered, numberedSections, pickArea } from "./weekly-context.ts";
import { lastState, resumeFrom, stateMarker } from "./weekly-state.ts";
import { DEFAULTS as CONFIG_DEFAULTS, DEFAULT_CONFIG_PATH, loadConfig, resolveConfig, withVariables } from "./config.ts";
import { confirmSystem, findSystem, confirmPrompt, confirmProblems, settledSeverity } from "./weekly-prompts.ts";
import { localImports } from "./imports.ts";
import { issueTitlesFor, titleHistoryPrompt } from "./title-history.ts";
import { missingCheckerNote, summaryBody, summaryTitle } from "./weekly-summary.ts";

// Room for the models that think before they answer: Gemini spent 15,000 tokens thinking on a 45,000 token area.
const FIND_MAX_TOKENS = 24_000;
const CONFIRM_MAX_TOKENS = 12_000;
const CONFIRM_PARALLEL = 3;
const CITED_FILES = 4;
const MAX_ISSUE_BODY = 60_000;
// Gemini 3.7 Flash, tried as the bug finder, thought past two minutes on a whole area, three times in a row, so a weekly call gets five minutes and
// one retry. A call that times out is charged to the cap at its full ceiling.
export const GATEWAY_OPTIONS = { timeoutMs: 300_000, retries: 1 };

/** The weekly settings: code defaults, then the repository's config, then the caller's repository variables. */
export function weeklySettings(env = process.env, config = resolveConfig({}), modelSettings = parseSettings(config)) {
  const weekly = withVariables(config, "weekly", env);
  return {
    maxUsd: capFor(modelSettings, "weekly"),
    contextTokens: weekly.context_tokens,
    confirmContextTokens: weekly.confirm_context_tokens,
    excludePaths: weekly.exclude_paths,
    importAliases: weekly.import_aliases,
    project: config.project,
    about: weekly.about,
    areasDir: weekly.areas_dir,
    projectRulesFile: weekly.project_rules_file,
    securityFocus: weekly.security_focus,
    bugFocus: weekly.bug_focus,
    autoFixSeverities: weekly.auto_fix_severities,
    fixLabel: config.fix_issues?.label ?? "",
  };
}

type WeeklyGateway = {
  profilesFor(role: string): string[];
  forRole(role: string, options?: { excludeProfiles?: string[] }): {
    completeJson(options: Parameters<GatewayClient["completeJson"]>[0]): Promise<{ value: unknown; model: string; profile?: string }>;
  };
};

/** Use one pass when both finder roles have the same profile chain. */
export function finderPasses(gateway: Pick<WeeklyGateway, "profilesFor">): { kind: FindKind; role: "weekly_security" | "weekly_bug" }[] {
  const security = gateway.profilesFor("weekly_security");
  const bug = gateway.profilesFor("weekly_bug");
  const same = security.length === bug.length && security.every((name, i) => name === bug[i]);
  return same ? [{ kind: "both", role: "weekly_security" }]
    : [{ kind: "security", role: "weekly_security" }, { kind: "bug", role: "weekly_bug" }];
}

const plain = (text: string) => String(text ?? "").replace(/\s*[–—]\s*/g, ", ");

/** The repo paths a finding points at: its file, the files it says the case runs through, and paths in its text. */
export function citedFiles(finding: Pick<Finding, "file" | "failing_case" | "evidence">, related: string[] = []) {
  const inText = `${finding.failing_case}\n${finding.evidence}`.match(/[\w@()[\].-]+(?:\/[\w@()[\].-]+)+\.[a-z]{1,5}\b/gi) ?? [];
  const paths = [finding.file, ...related, ...inText].map((p) => normalisePath(p).path).filter((p) => p && !p.split("/").includes(".."));
  return [...new Set(paths)].slice(0, CITED_FILES);
}

/** Whether the quoted evidence is really in the file. A finding whose quote is not there was read from memory, not the code. */
export function evidenceFound(evidence: string, fileText: string) {
  const fileLines = new Set(fileText.split("\n").map((l: string) => l.trim()).filter(Boolean));
  const quoted = String(evidence ?? "")
    .split("\n")
    .map((l) => l.replace(/^\s*\d+\s{1,4}/, "").trim())
    .filter((l) => l.length > 3 && !/^\.{3}$|^…$/.test(l));
  if (!quoted.length) return false;
  const hits = quoted.filter((l) => fileLines.has(l) || [...fileLines].some((f) => f.includes(l))).length;
  return hits * 2 >= quoted.length;
}

async function findPass({ gateway, kind, prompt, system }: { gateway: ReturnType<WeeklyGateway["forRole"]>; kind: FindKind; prompt: string; system: string }) {
  const answer = await gateway.completeJson({ system, prompt, maxTokens: FIND_MAX_TOKENS, validate: (v: unknown) => findingProblems(v) });
  const list = (Array.isArray(answer.value) ? answer.value : (answer.value as { findings: Record<string, unknown>[] }).findings) as Record<string, unknown>[];
  const findings = list.map((raw: Record<string, unknown>) => {
    const { finding } = toFinding(raw) as { finding: Finding };
    finding.title = plain(finding.title);
    finding.failing_case = plain(finding.failing_case);
    const related = Array.isArray(raw.related_files) ? raw.related_files.map(String) : [];
    return { finding, related, foundBy: answer.model, pass: kind === "both" ? finding.kind : kind,
      ...(answer.profile ? { foundByProfile: answer.profile } : {}) };
  });
  return { findings, model: answer.model, ...(answer.profile ? { profile: answer.profile } : {}) };
}

async function pool<T, R>(items: T[], size: number, work: (item: T, index: number) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]!, i);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * What the checker reads: the cited files, then the local files each of them imports directly, within the budget. An
 * oversized cited file is given as the section around the cited line. When the rest does not fit, the largest imported
 * files are left out first, then the largest cited ones, and each is listed.
 */
export function confirmFiles({ git, sha, files, finding, budgetTokens = CONFIG_DEFAULTS.weekly.confirm_context_tokens, aliases = {} }: { git: Pick<AreaReader, "show">; sha: string; files: string[]; finding?: Pick<Finding, "file" | "line" | "evidence"> | undefined; budgetTokens?: number; aliases?: Record<string, string> | undefined }) {
  const show = (s: string, p: string) => git.show(s, p);
  const budget = budgetTokens * CHARS_PER_TOKEN;
  const entries: ConfirmEntry[] = [];
  const missing = [];
  const seen = new Set();
  for (const file of files) {
    const text = show(sha, file);
    if (text === null) {
      missing.push(`${file} (not in the repository)`);
      continue;
    }
    seen.add(file);
    entries.push({ file, text, cited: true });
  }
  const cache = new Map();
  for (const entry of entries.filter((e) => e.cited)) {
    for (const file of localImports(entry.file, entry.text!, { show, sha, configured: aliases, cache })) {
      if (seen.has(file)) continue;
      seen.add(file);
      entries.push({ file, text: show(sha, file)!, cited: false });
    }
  }
  for (const entry of entries) {
    entry.block = numbered(entry.file, entry.text!);
    if (finding && entry.file === finding.file && entry.block.length > budget) {
      let excerpt: string | undefined;
      for (const section of numberedSections(entry.file, entry.text!, budget)) {
        if (section.first > finding.line) break;
        if (section.last < finding.line) continue;
        excerpt ??= section.text;
        if (evidenceFound(finding.evidence, section.text)) {
          excerpt = section.text;
          break;
        }
      }
      entry.block = excerpt ?? entry.block;
    }
  }
  let used = entries.reduce((sum, e) => sum + e.block!.length, 0);
  const bySize = (list: ConfirmEntry[]) => list.sort((a, b) => b.block!.length - a.block!.length);
  for (const entry of [...bySize(entries.filter((e) => !e.cited)), ...bySize(entries.filter((e) => e.cited))]) {
    if (used <= budget) break;
    entry.dropped = true;
    used -= entry.block!.length;
  }
  // A large cited file left out can free room for imports dropped before it, smallest first.
  for (const entry of bySize(entries.filter((e) => e.dropped)).reverse()) {
    if (used + entry.block!.length > budget) continue;
    entry.dropped = false;
    used += entry.block!.length;
  }
  for (const entry of entries.filter((e) => e.dropped)) {
    missing.push(`${entry.file} (${entry.cited ? "cited" : "imported"}, too large for the budget)`);
  }
  const kept = entries.filter((e) => !e.dropped);
  return { blocks: kept.map((e) => e.block!), missing, imported: kept.filter((e) => !e.cited).map((e) => e.file) };
}

/**
 * One weekly review. Batch by batch: the find calls, findings that do not point at real code in the batch dropped, the
 * rest checked by a different model. A file counts as reviewed once every batch it is in has been found over and every
 * finding from those batches checked, so the spend cap never leaves an unchecked finding behind a reviewed file. Files
 * an earlier run did not reach, and files changed since, come first. Files the cap stops before are recorded in the
 * summary issue for the next run of the area. Confirmed findings are filed, and one summary issue is posted, closed. A
 * dry run posts nothing.
 */
export async function runWeekly({ git, gateway, spend, github, repo, area, sha, settings, date, dryRun, log = console.log }: { git: AreaReader; gateway: WeeklyGateway; spend: Spend; github: GitHub; repo: string; area: string; sha: string; settings: WeeklySettings; date: string; dryRun?: boolean; log?: (message: string) => void }): Promise<WeeklyOutcome> {
  const excludePaths = settings.excludePaths ?? [];
  const issues = await github.listIssuesWithLabel();
  const { scope } = areaScope({ area, sha, git, areasDir: settings.areasDir, excludePaths });
  const resume = resumeFrom({ state: lastState(issues, area), scope, sha, git });
  const context = buildAreaContext({ area, sha, git, budgetTokens: settings.contextTokens, areasDir: settings.areasDir,
    projectRulesFile: settings.projectRulesFile, excludePaths, todo: resume.todo });
  log(`Area ${area} at ${sha.slice(0, 7)}: ${context.files.length} files in scope, ${context.todo.length} still to review, `
    + `${context.excluded.length} left out as data, ${context.batches.length} batches.`);
  log(`Resume: ${resume.note}.`);
  log(`Changed in the last seven days: ${context.changed.join(", ") || "nothing"}`);

  const passDefs = finderPasses(gateway).map((p) => ({
    ...p,
    gateway: gateway.forRole(p.role),
    system: findSystem(p.kind, { project: settings.project, about: settings.about, projectRulesFile: settings.projectRulesFile,
      securityFocus: settings.securityFocus, bugFocus: settings.bugFocus }),
  }));
  log(`Find calls per batch: ${passDefs.map((p) => p.kind === "both" ? "one for security faults and bugs" : p.kind).join(", ")}.`);
  const remaining = new Map(context.files.map((file) => [file, 0]));
  const batches = context.batches.map((sections) => {
    const files = [...new Set(sections.map((section) => section.file))];
    for (const file of files) remaining.set(file, remaining.get(file)! + 1);
    return { sections, files };
  });
  const lineCount = (s: string, path: string) => {
    const text = git.show(s, path);
    if (text === null) return null;
    return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  };

  const passes: WeeklyPass[] = [];
  const dropped: CheckedFinding[] = [];
  const checkedInOrder: FoundFinding[] = [];
  const confirmed: CheckedFinding[] = [];
  const unconfirmed: CheckedFinding[] = [];
  const unchecked: CheckedFinding[] = [];
  let capped = false;
  let missingChecker = false;
  let checkerFailed = false;
  const check = async (item: FoundFinding) => {
    if (capped) return unchecked.push({ ...item, src: item, reason: "the run's spend cap was reached" });
    try {
      const { blocks, missing } = confirmFiles({ git, sha, files: citedFiles(item.finding, item.related), finding: item.finding,
        budgetTokens: settings.confirmContextTokens, aliases: settings.importAliases });
      const checker = gateway.forRole("weekly_confirm", { excludeProfiles: [item.foundByProfile!] });
      const options = {
        system: confirmSystem(settings.project),
        prompt: confirmPrompt({ finding: item.finding, ruleText: context.ruleText, rulePath: context.rulePath, area, sha, fileBlocks: blocks, missing }),
        maxTokens: CONFIRM_MAX_TOKENS,
        validate: confirmProblems,
      };
      const answer = await checker.completeJson(options);
      const checkerAttribution = { checkedBy: answer.model, checkedByProfile: answer.profile };
      const reason = plain(String((answer.value as ConfirmAnswer).reason).trim());
      if ((answer.value as ConfirmAnswer).confirmed) {
        const severity = settledSeverity(item.finding.severity, (answer.value as ConfirmAnswer).severity);
        confirmed.push({ ...item, src: item, ...checkerAttribution, reason, finding: { ...item.finding, severity: severity as Finding["severity"] } });
      } else unconfirmed.push({ ...item, src: item, ...checkerAttribution, reason });
    } catch (error) {
      if (error instanceof SpendCapError) capped = true;
      else if (error instanceof IndependentConfirmationError) missingChecker = true;
      else checkerFailed = true;
      unchecked.push({ ...item, src: item, reason: error instanceof SpendCapError ? "the run's spend cap was reached" : (error as Error).message });
    }
  };

  for (const [i, { sections, files }] of batches.entries()) {
    const batch = i + 1;
    log(`Reviewing batch ${batch} of ${batches.length}: ${files.join(", ")}`);
    const source = context.header + sections.map((section) => section.text).join("\n\n");
    const prompt = source + titleHistoryPrompt(issueTitlesFor(issues, files), context.budgetChars - source.length);
    const results: WeeklyPass[] = await Promise.all(passDefs.map(async (p) => {
      try {
        return { kind: p.kind, batch, ...(await findPass({ gateway: p.gateway, kind: p.kind, prompt, system: p.system })) };
      } catch (error) {
        log(`The ${p.kind === "both" ? "find" : p.kind} pass for batch ${batch} failed: ${(error as Error).message}`);
        return { kind: p.kind, batch, findings: [], error: (error as Error).message, capped: error instanceof SpendCapError };
      }
    }));
    passes.push(...results);

    const toCheck: FoundFinding[] = [];
    for (const item of results.flatMap((p) => p.findings)) {
      const { finding } = item;
      const located = await checkLocation(finding, { sha, reader: { lineCount } });
      const shown = sections.filter((s) => s.file === finding.file && s.first <= finding.line && finding.line <= s.last);
      if (!located.ok) dropped.push({ ...item, src: item, reason: located.reason });
      else if (!shown.length) dropped.push({ ...item, src: item, reason: "the cited location was outside the review batch" });
      else if (!shown.some((s) => evidenceFound(finding.evidence, s.text))) {
        dropped.push({ ...item, src: item, reason: `the quoted evidence is not in ${finding.file}` });
      } else toCheck.push(item);
    }
    if (results.some((p) => p.capped)) capped = true;
    const uncheckedBefore = unchecked.length;
    checkedInOrder.push(...toCheck);
    await pool(toCheck, CONFIRM_PARALLEL, check);
    if (results.every((p) => !p.error) && unchecked.length === uncheckedBefore) {
      for (const file of files) remaining.set(file, remaining.get(file)! - 1);
    }
    if (capped) break;
  }

  const unreadable = new Set(context.unreadable);
  const reviewedNow = new Set(context.files.filter((file) => remaining.get(file) === 0 && !unreadable.has(file)));
  const todo = new Set(context.todo);
  const pending = context.todo.filter((file) => !reviewedNow.has(file));
  const coverage: WeeklyCoverage = {
    total: context.files.length,
    reviewedNow: reviewedNow.size,
    earlier: context.files.filter((file) => !todo.has(file) && !reviewedNow.has(file)).length,
    pending,
    unreadable,
    excluded: context.excluded.length,
    resumedFrom: resume.from ?? null,
  };
  const rank = (o: CheckedFinding) => checkedInOrder.indexOf(o.src);
  for (const list of [confirmed, unconfirmed, unchecked]) list.sort((a, b) => rank(a) - rank(b));

  if (missingChecker && !dryRun) log(`${missingCheckerNote} Set jobs.weekly_confirm in .github/codehawk.json.`);
  const outcomes: [string, CheckedFinding][] = [
    ...confirmed.map((o) => ["CONFIRMED", o] as [string, CheckedFinding]),
    ...unconfirmed.map((o) => ["NOT CONFIRMED", o] as [string, CheckedFinding]),
    ...unchecked.map((o) => ["NOT CHECKED", o] as [string, CheckedFinding]),
    ...dropped.map((o) => ["DROPPED", o] as [string, CheckedFinding]),
  ];
  for (const item of passes.flatMap((p) => p.findings)) {
    const [state, o] = outcomes.find(([, x]) => x.src === item)!;
    const f = o.finding;
    log(`\n[${item.pass} / ${item.foundBy}] ${state}: ${f.title}\n  ${f.severity}, ${f.file}:${f.line}\n  case: ${f.failing_case}\n  ${o.checkedBy ? `${o.checkedBy}: ` : ""}${o.reason}`);
  }

  const source = `weekly review of ${area}`;
  let filing = null;
  if (dryRun) {
    for (const c of confirmed) {
      const issue = issueFor(c.finding, { repo, sha, source, autoFix: settings.autoFixSeverities, fixLabel: settings.fixLabel });
      log(`\nWould file: ${issue.title}\nLabels: ${issue.labels.join(", ")}\n${issue.body}`);
    }
  } else if (confirmed.length) {
    filing = await fileFindings({ github, findings: confirmed.map((c) => c.finding), repo, sha, source, date, autoFix: settings.autoFixSeverities, fixLabel: settings.fixLabel });
  } else filing = { filed: [], seenAgain: [], repeatedInRun: [] };

  const report = { repo, area, sha, date, coverage, batchCount: batches.length, passes, capped, missingChecker,
    confirmed, unconfirmed, dropped, unchecked, filing, spend, dryRun };
  const body = summaryBody(report);
  const title = summaryTitle(area, date);
  const marker = stateMarker({ area, sha, scope: context.scope, pending });
  if (!marker) log(`The list of ${pending.length} files still to review is too large to record, so the next run of ${area} starts over.`);
  const withState = (text: string) => (marker ? `${text}\n${marker}\n` : text);
  let summary = null;
  if (dryRun) log(`\nWould post the summary issue "${title}":\n\n${body}`);
  else {
    await github.ensureLabels();
    const issueBody = withState(body).length <= MAX_ISSUE_BODY ? withState(body) : withState(summaryBody({ ...report, details: false }));
    summary = await github.createIssue({ title, body: issueBody, labels: [BOT_LABEL, "info"] });
    await github.request("PATCH", `/repos/${repo}/issues/${summary.number}`, { state: "closed", state_reason: "completed" });
    log(`Summary: ${summary.url}`);
  }
  log(`Reviewed this run: ${coverage.reviewedNow}. Reviewed earlier and unchanged: ${coverage.earlier}. Still to review: ${pending.length}. `
    + `Left out as data: ${coverage.excluded}.`);
  for (const file of pending) log(`Still to review: ${file}${unreadable.has(file) ? " (could not read from Git)" : ""}`);
  log(`Spent $${spend.spent().toFixed(4)}${spend.cap === null ? " (uncapped)" : ` of the $${spend.cap} cap`}.`);
  // A missing checker leaves files pending, but an uncapped search of a pending file counts as progress for the exit status.
  const madeProgress = context.todo.some((file) => reviewedNow.has(file) || (missingChecker && !capped && !unreadable.has(file)));
  const failed = checkerFailed || passes.some((p) => p.error && !p.capped) || (context.todo.length > 0 && !madeProgress);
  return { context, coverage, passes, confirmed, unconfirmed, dropped, unchecked, filing, summary, body, title, failed };
}

function parseArgs(argv: string[]) {
  const args: { dryRun?: boolean; area?: string | undefined; ref?: string | undefined } = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") args.dryRun = true;
    else if (argv[i] === "--area") args.area = argv[++i];
    else if (argv[i] === "--ref") args.ref = argv[++i];
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  return args;
}

export async function main() {
  const env = process.env;
  const args = parseArgs(process.argv.slice(2));
  const dryRun = args.dryRun || env.DRY_RUN === "true";
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  const github = createGitHub({ repo });
  const path = env.CODEHAWK_CONFIG || DEFAULT_CONFIG_PATH;
  let setup: Setup | undefined, spend: Spend | undefined;
  try {
    setup = await resolveSetup({ github, repo, path, env });
    spend = createSpend(capFor(setup.settings, "weekly"), { allowUncapped: true });
    await checkSetup({ setup, roles: ["weekly_security", "weekly_bug", "weekly_confirm"] });
    const settings = weeklySettings(env, loadConfig(path), setup.settings);
    const git = gitAreaReader();
    const sha = git.revParse(args.ref ?? "HEAD");
    const area = pickArea({ areas: git.areas(sha, settings.areasDir), override: args.area ?? env.AREA, areasDir: settings.areasDir });

    const monitored = monitorInference(createInference({ config: setup.inference, env, metadata: { source: "codehawk", job: "weekly-review", repo: repo.split("/")[1], area },
      spend, ...GATEWAY_OPTIONS }), setup);
    const gateway = monitored.client;
    const date = new Date().toISOString().slice(0, 10);
    const result = await runWeekly({ git, gateway, spend, github, repo, area, sha, settings, date, dryRun });
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `## ${result.title}\n\n${result.body}\n`);
    if (monitored.problem()) throw monitored.problem();
    reportSpend(spend, env);
    if (result.failed) process.exitCode = 1;
    return result;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    return reportProblem(error, env, path, setup, spend, "weekly").result;
  }
}
