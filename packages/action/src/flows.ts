import type { BrowserInstance, BrowserWorker, BrowserPage, BrowserContext, BrowserSpawn, ConsoleEvidence, NetworkEvidence } from "./browser-types.ts";
import type { GatewayClient, Spend } from "./gateway.ts";
import type { GitHub } from "./github.ts";
import type { Flow, Library, FlowFile, SetupStep } from "./flows-spec.ts";
import type { FlowResult } from "./flows-run.ts";
import type { Redactor, FlowEvidence, Diagnosis, } from "./flows-diagnosis.ts";
import type { Exec } from "./child-sandbox.ts";
import type { BrowserBypass, PreviewLookup } from "./flows-preview.ts";
export interface FlowReport extends FlowResult { name: string; user: string; why: string; setup: SetupStep[]; dir?: string; consoleErrors?: ConsoleEvidence[]; networkFailures?: NetworkEvidence[]; outcome?: string; evidence?: Partial<FlowEvidence>; diagnosis?: Diagnosis; videoUrl?: string; screenshotUrl?: string }
interface CompletedReport extends FlowReport { outcome: string; evidence: Partial<FlowEvidence> }
export type { ReadinessOptions } from "./browser-types.ts";
import type { ReadinessOptions } from "./browser-types.ts";
interface ProfileRow { profile: string; connection: string | undefined; model: string; calls: number; input: number; output: number; usd: number; estimated: boolean | undefined }
import { writeFlowReport, reportFlows } from "./flows-report.ts";
import { ownBotLogin, hasMarker } from "./github.ts";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createSpend } from "./gateway.ts";
import { capFor, parseSettings, SettingsError, setupFromSettings, resolveSetup, checkSetup, SetupError, reportProblem, reportSpend, monitorInference, settingsPending, reportSettingsPending, setupComments, type Setup } from "./settings.ts";
import { DEFAULT_CONFIG_PATH } from "./config.ts";
import { createInference } from "./inference.ts";
import { createGitHub, defang } from "./github.ts";
import { cell, COMMENT_MARKER, flowsComment, STATUS_TEXT } from "./flows-comment.ts";
import { classifyFlowResult, configuredSecrets, createConfiguredSecretRedactor, diagnoseFlow, prepareFlowEvidence } from "./flows-diagnosis.ts";
import { childEnv } from "./child-env.ts";
import { applicationConfig, createSandboxRunner, startApplication } from "./child-sandbox.ts";
import { startBrowserWorker } from "./flows-browser.ts";
import { planFlows, runFlow, signIn } from "./flows-run.ts";
import { orderFlows, runSetups, setupAllowed } from "./flows-setup.ts";
import { createStore, s3Config, WEEK_SECONDS } from "./flows-s3.ts";
import { assertNoConfiguredSecretNames, filesFromGitDiff, parseFlowsFile } from "./flows-spec.ts";
import { checkPreviewUrl, flowsTarget, forkComment, pollPreview, previewComment, previewConfig, PreviewRequestError, resolvePreviewPull, waitForPreview } from "./flows-preview.ts";

export { applicationConfig, startApplication };

const PLAYWRIGHT_IMAGE = "mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27";
const APPLICATION_EXITED = "application container exited before the flows finished";
const FLOW_APPLICATION_EXIT = "The application container exited during this flow.";
const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith("../") && !isAbsolute(part);
};

/** Only call after all repository-controlled containers have stopped. */
export async function writeReports({ outDir, outputRoot, record, body }: { outDir: string; outputRoot: string; record: unknown; body: string }) {
  const reports: [string, string][] = [["results.json", JSON.stringify(record, null, 2)], ["comment.md", body]];
  const validate = async (name: string) => {
    if (await realpath(outDir) !== outputRoot) throw new Error("report parent path must stay inside the original output directory");
    const target = join(outDir, name);
    const stat = await lstat(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error("report target path must be a regular file, not a symlink");
    return target;
  };
  // Refuse either unsafe target before replacing any report.
  for (const [name] of reports) await validate(name);
  for (const [name, text] of reports) {
    const temporary = join(outDir, `.report-${randomUUID()}`);
    let created = false;
    try {
      const file = await open(temporary, "wx", 0o600);
      created = true;
      try { await file.writeFile(text); }
      finally { await file.close(); }
      // Replacing the directory entry cannot follow a symlink or modify a hard link's other names.
      await rename(temporary, await validate(name));
    } finally { if (created) await unlink(temporary).catch(() => {}); }
  }
}

/** Probe only the trusted application's address, without reading or reporting its response body. */
export async function waitForApplication(baseUrl: string | URL | Request, { fetch = globalThis.fetch, attempts = 60, timeoutMs = 60_000, requestTimeoutMs = 1000, intervalMs = 500, check = () => {}, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }: ReadinessOptions = {}) {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < attempts && Date.now() < deadline; attempt++) {
    check();
    try {
      const response = await fetch(baseUrl, { redirect: "manual", signal: AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now()))) });
      const ready = response.status >= 200 && response.status < 400;
      await response.body?.cancel();
      if (ready) { check(); return; }
    } catch { /* Application and transport details are not safe diagnostics. */ }
    check();
    if (attempt + 1 < attempts && Date.now() < deadline) await sleep(Math.min(intervalMs, deadline - Date.now()));
  }
  throw new Error("application did not become ready");
}

export const DEFAULTS = {
  flows: ".github/codehawk-flows.json",
  baseUrl: "http://localhost:3000",
};

export const slug = (text: unknown) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "flow";

function profileReport(spend: Pick<Spend, "calls">) {
  const rows = new Map<string, ProfileRow>();
  const selections = new Set<string>();
  for (const call of spend.calls) {
    if (!call.profile) continue;
    const key = JSON.stringify([call.profile, call.connection, call.model]);
    const row = rows.get(key) ?? { profile: call.profile, connection: call.connection, model: call.model, calls: 0, input: 0, output: 0, usd: 0, estimated: false };
    row.calls++;
    row.input += call.input!;
    row.output += call.output!;
    row.usd += call.usd;
    row.estimated ||= call.estimated;
    rows.set(key, row);
    selections.add(`${call.role}: ${call.profile}`);
  }
  if (!rows.size) return "";
  return ["", "", "| Profile | Connection | Model | Calls | Tokens in | Tokens out | USD |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: |",
    ...[...rows.values()].sort((a, b) => b.usd - a.usd).map((r) => `| ${cell(r.profile)} | ${cell(r.connection)} | ${cell(r.model, 200)} | ${r.calls} | ${r.input} | ${r.output} | ${r.usd.toFixed(4)}${r.estimated ? " (part estimated)" : ""} |`),
    "", `Profiles used: ${[...selections].map((selection) => cell(selection)).join(", ")}.`,
  ].join("\n");
}

export async function prFiles(github: Pick<GitHub, "request">, repo: string, pull: string | undefined): Promise<FlowFile[]> {
  const files: FlowFile[] = [];
  for (let page = 1; page <= 30; page++) {
    const { data } = await github.request("GET", `/repos/${repo}/pulls/${pull}/files?per_page=100&page=${page}`);
    files.push(...data);
    if (data.length < 100) break;
  }
  return files;
}

export function gitFiles(cwd: string, base: string, head: string, env = process.env) {
  const text = execFileSync("git", ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U2", `${base}...${head}`, "--"], { cwd, env: childEnv(env), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return filesFromGitDiff(text);
}

/** Replaces the run's earlier comment (found by its marker and the bot's login), or posts the first one. */
export async function upsertComment(github: Pick<GitHub, "request" | "comment">, repo: string, pull: string | number | undefined, botLogin: string | undefined, body: string) {
  for (let page = 1; page <= 10; page++) {
    const { data } = await github.request("GET", `/repos/${repo}/issues/${pull}/comments?per_page=100&page=${page}`);
    const mine = data.find((c: { user: { login: unknown; }; body: unknown; }) => ownBotLogin(c.user?.login, botLogin) && hasMarker(c.body, COMMENT_MARKER));
    if (mine) {
      await github.request("PATCH", `/repos/${repo}/issues/comments/${mine.id}`, { body: defang(body) });
      return { id: mine.id, updated: true };
    }
    if (data.length < 100) break;
  }
  const created = await github.comment(pull as number, body);
  return { id: created.id, updated: false };
}

export async function runOne({ browser, worker, flow, library, gateway, baseUrl, outDir, log, bypass, redact = (value) => value, setup = async () => ({ ok: true, reason: "" }), applicationFailure = () => undefined }: { browser?: Pick<BrowserInstance, "newContext">; worker?: BrowserWorker; flow: Flow; library: Library; gateway: GatewayClient; baseUrl: string; outDir: string; log?: (message: string) => void; bypass?: BrowserBypass | null; redact?: Redactor; setup?: (flow: Flow) => Promise<{ ok: boolean; reason: string }>; applicationFailure?: () => string | undefined }): Promise<FlowReport> {
  const dir = join(outDir, slug(redact(flow.name)));
  await mkdir(dir, { recursive: true });
  let context: BrowserContext | undefined;
  // Thrown after cleanup, so a failed evidence read never hides an earlier error.
  let finishError: { error: unknown } | undefined;
  let page: BrowserPage | undefined;
  let started = false;
  let consoleErrors: ConsoleEvidence[] = [];
  let networkFailures: NetworkEvidence[] = [];
  const pageUrl = () => worker ? worker.readPage().then((state) => typeof state?.url === "string" ? state.url : "").catch(() => "") : page!.url();
  let result: FlowResult | undefined;
  try {
    if (worker) await worker.startFlow({ baseUrl, dir, ...(bypass === undefined ? {} : { bypass }) });
    else {
      context = await browser!.newContext({ baseURL: baseUrl, viewport: { width: 1280, height: 720 }, recordVideo: { dir, size: { width: 1280, height: 720 } } });
      page = await context.newPage();
    }
    started = true;
    try {
      if (!applicationFailure()) {
        if (worker) await worker.signIn({ signIn: library.signIn, user: library.users[flow.user]! });
        else await signIn(page!, library.signIn, library.users[flow.user]!);
      }
    } catch (error) {
      result = { status: "blocked", step: null, stepText: "", url: redact(await pageUrl()),
        reason: `signing in as ${redact(flow.user)} failed: ${redact(String((error as Error | null)?.message ?? error)).split("\n")[0]}`, history: [] };
    }
    if (!result && !applicationFailure() && flow.setup?.length) {
      const done = await setup(flow);
      if (!done.ok) result = { status: "blocked", step: null, stepText: "", url: redact(await pageUrl()), reason: redact(done.reason), history: [] };
    }
    if (!result && !applicationFailure()) {
      if (worker) await worker.perform({ action: { action: "goto", step: 1, url: flow.start }, baseUrl }).catch(() => {});
      else await page!.goto(new URL(flow.start, baseUrl).href, { waitUntil: "load", timeout: 60_000 }).catch(() => {});
      result = await runFlow({ page, worker, flow, gateway, baseUrl, log, redact, applicationFailure });
    }
  } catch (error) {
    if (!applicationFailure()) throw error;
  } finally {
    const reason = applicationFailure();
    if (!result && reason) {
      result = { status: "failed", step: null, stepText: "", url: started ? redact(await pageUrl()) : "", reason, history: [] };
    }
    if (worker) {
      if (started) {
        try {
          const evidence = await worker.finishFlow();
          consoleErrors = evidence.consoleErrors;
          networkFailures = evidence.networkFailures;
        } catch (error) {
          if (!applicationFailure()) finishError = { error };
        }
      }
    } else {
      await page?.screenshot({ path: join(dir, "final.png"), fullPage: false }).catch(() => {});
      const video = page?.video();
      await context?.close();
      if (video) await rename(await video.path(), join(dir, "video.webm")).catch(() => {});
    }
  }
  if (finishError) throw finishError.error;
  const reportFlow = redact({ name: flow.name, user: flow.user, why: flow.why ?? "", setup: flow.setup ?? [] });
  return { ...result!, ...reportFlow, dir, consoleErrors, networkFailures };
}

interface PreparedPreview {
  repo: string;
  sha: string;
  pull: string;
  botLogin: string;
  settings: unknown;
  branch: string;
  target: Extract<PreviewLookup, { kind: "ready" }>;
  files: FlowFile[];
}
const PREVIEW_CONTEXT = ".codehawk-preview/context.json";

/** Runs only trusted action code, with no caller checkout or dependency install. */
export async function preparePreviewJob(env: NodeJS.ProcessEnv, github: Pick<GitHub, "request" | "comment">, log = console.log) {
  const repo = env.GITHUB_REPOSITORY!, sha = env.PR_HEAD_SHA!, botLogin = env.CODEHAWK_BOT_LOGIN!;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[a-f0-9]{40}$/.test(sha) || !/^\d+$/.test(env.PR_NUMBER ?? "") || !botLogin?.endsWith("[bot]")) throw new Error("invalid preview job identity");
  // Lookup needs no protection bypass. Only the browser job receives that secret.
  const config = previewConfig({ ...env, FLOWS_PREVIEW_BYPASS: "none", CODEHAWK_PREVIEW_BYPASS_SECRET: "", CODEHAWK_PREVIEW_BYPASS_CLIENT_ID: "" });
  let pull = env.PR_NUMBER!;
  let lookup: PreviewLookup;
  try {
    const resolved = await resolvePreviewPull({ github, repo, sha, pull, label: config.label });
    if (resolved.kind === "skip") { log(`flows: ${resolved.reason}`); return 0; }
    pull = String(resolved.number);
    if (resolved.kind === "fork") { await upsertComment(github, repo, pull, botLogin, forkComment()); return 1; }
    lookup = await pollPreview({ github, repo, sha, config });
  } catch (error) {
    if (!(error instanceof PreviewRequestError)) throw error;
    lookup = { kind: "missing", failedStep: error.step };
  }
  if (lookup.kind === "skip") { log(`flows: ${lookup.reason}`); return 0; }
  if (lookup.kind !== "ready") { await upsertComment(github, repo, pull, botLogin, previewComment({ lookup, sha, config })); return 1; }
  const path = env.CODEHAWK_CONFIG || DEFAULT_CONFIG_PATH;
  let setup: Setup;
  try { setup = await resolveSetup({ github, repo, path, env }); }
  catch (error) {
    if (!(error instanceof SetupError)) throw error;
    const problem = reportProblem(error, env, path, undefined, undefined, "flows");
    await upsertComment(github, repo, pull, botLogin, `${COMMENT_MARKER}\n${problem.body}`);
    return 1;
  }
  const context: PreparedPreview = { repo, sha, pull, botLogin, settings: setup.settings, branch: setup.branch, target: lookup, files: await prFiles(github, repo, pull) };
  await mkdir(".codehawk-preview", { recursive: true });
  await writeFile(PREVIEW_CONTEXT, JSON.stringify(context));
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, "ready=true\n");
  return 0;
}

async function readPreparedPreview(env: NodeJS.ProcessEnv): Promise<PreparedPreview> {
  const context: PreparedPreview = JSON.parse(await readFile(PREVIEW_CONTEXT, "utf8"));
  const config = previewConfig(env);
  if (context.repo !== env.GITHUB_REPOSITORY || context.sha !== env.PR_HEAD_SHA || context.pull !== env.PR_NUMBER ||
      !context.botLogin?.endsWith("[bot]") || context.target?.kind !== "ready" || !Array.isArray(context.files) ||
      !checkPreviewUrl(context.target.origin, config.hosts).ok) throw new Error("preview context does not match this run");
  return context;
}

/** Treat browser artifacts as data. Never install dependencies or execute their contents. */
export async function reportPreviewJob(env: NodeJS.ProcessEnv, github: Pick<GitHub, "request" | "comment">) {
  const path = ".codehawk-flows/comment.md";
  let body: string;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 60_000) throw new Error("invalid preview report");
    body = await readFile(path, "utf8");
    if (!body.startsWith(`${COMMENT_MARKER}\n### Code Hawk test run\n`)) throw new Error("invalid preview report");
  } catch {
    body = `${COMMENT_MARKER}\n### Code Hawk test run\n\nThe browser job stopped before it could produce a report. See the run log for the environment blocker.`;
  }
  const redact = createConfiguredSecretRedactor(configuredSecrets({ env }));
  await upsertComment(github, env.GITHUB_REPOSITORY!, env.PR_NUMBER, env.CODEHAWK_BOT_LOGIN, redact(body));
  return 0;
}

export async function main(argv = process.argv.slice(2), env = process.env, log = console.log, deps: { spawn?: BrowserSpawn; exec?: Exec; readiness?: ReadinessOptions; github?: Pick<GitHub, "request" | "comment">; gateway?: GatewayClient; startBrowser?: typeof startBrowserWorker; store?: Pick<ReturnType<typeof createStore>, "put"> } = {}) {
  const stage = env.CODEHAWK_FLOWS_STAGE || "all";
  if (!["all", "prepare", "browser", "run", "report"].includes(stage)) throw new Error("invalid flows stage");
  const target = flowsTarget(env);
  const reportDir = join(env.RUNNER_TEMP || ".", "codehawk-flows");
  if (stage === "prepare" || (stage === "report" && target === "preview")) {
    const github = deps.github ?? createGitHub({ repo: env.GITHUB_REPOSITORY!, token: env.GITHUB_TOKEN });
    return stage === "prepare" ? preparePreviewJob(env, github, log) : reportPreviewJob(env, github);
  }
  if (stage === "report") {
    const repo = env.GITHUB_REPOSITORY;
    const pull = env.PR_NUMBER;
    const bot = env.CODEHAWK_BOT_LOGIN;
    if (!repo || !/^\d+$/.test(pull ?? "") || !bot?.endsWith("[bot]")) throw new Error("repository, PR number and bot login are required");
    const github = deps.github ?? createGitHub({ repo, token: env.GITHUB_TOKEN });
    await reportFlows(reportDir, (body) => upsertComment(github, repo, pull, bot, body));
    return 0;
  }
  if (stage === "browser" && (target !== "preview" || env.GITHUB_TOKEN || env.ACTIONS_ID_TOKEN_REQUEST_URL || env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)) throw new Error("the preview browser job must have no GitHub token or OIDC access");
  const prepared = stage === "browser" ? await readPreparedPreview(env) : null;
  const { spawn: spawnProcess = spawn, exec, readiness = {} } = deps;
  const { values: args } = parseArgs({
    args: argv,
    options: {
      flows: { type: "string", default: env.CODEHAWK_FLOWS || DEFAULTS.flows },
      "base-url": { type: "string", default: env.FLOWS_BASE_URL || DEFAULTS.baseUrl },
      "local-out": { type: "string" },
      "settings-file": { type: "string" },
      "diff-base": { type: "string" },
      "diff-head": { type: "string" },
      library: { type: "boolean", default: false },
      "allow-setup": { type: "boolean", default: false },
      only: { type: "string" },
    },
  });
  const preview = target === "preview" ? previewConfig(env) : null;
  let applicationSettings: ReturnType<typeof applicationConfig> | null = null;
  let applicationError: unknown;
  try { if (target === "container") applicationSettings = applicationConfig(env); }
  catch (error) { applicationError = error; }
  if (preview && args["local-out"] !== undefined) throw new Error("FLOWS_TARGET preview does not support --local-out");
  const cwd = process.cwd();
  const botPath = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const playwrightImage = env.PLAYWRIGHT_IMAGE ?? PLAYWRIGHT_IMAGE;
  const sandboxExec = createSandboxRunner({ image: playwrightImage, botPath, exec });
  const local = Boolean(args["local-out"]);
  const repo = env.GITHUB_REPOSITORY ?? "local/checkout";
  let pull = env.PR_NUMBER;
  let baseUrl = args["base-url"]!;
  let previewTarget: Extract<PreviewLookup, { kind: "ready" }> | undefined;
  let browserBypass: BrowserBypass | null | undefined;
  const botLogin = prepared?.botLogin ?? env.CODEHAWK_BOT_LOGIN;
  if (preview && (!botLogin?.endsWith("[bot]") || !/^[a-f0-9]{40}$/.test(env.PR_HEAD_SHA ?? "") || (pull && !/^\d+$/.test(pull)))) {
    throw new Error("PR_HEAD_SHA and CODEHAWK_BOT_LOGIN are required");
  }
  const github = local || prepared ? null : deps.github ?? createGitHub({ repo, token: env.GITHUB_TOKEN });
  const path = (local ? args["settings-file"] : undefined) ?? (env.CODEHAWK_CONFIG || DEFAULT_CONFIG_PATH);
  let setup: Setup | undefined, spend: Spend | undefined;
  try {
    if (prepared) setup = setupFromSettings(parseSettings(prepared.settings), env, prepared.branch);
    else if (local) {
      if (applicationError) throw applicationError;
      const text = await readFile(path, "utf8").catch((error) => {
        if (error.code === "ENOENT") return "{}";
        throw error;
      });
      let raw: unknown;
      try { raw = JSON.parse(text); }
      catch { throw new SetupError("invalid_settings", { field: "" }); }
      try { setup = setupFromSettings(parseSettings(raw), env); }
      catch (error) {
        if (error instanceof SettingsError) throw new SetupError("invalid_settings", { field: error.path });
        throw error;
      }
    } else setup = await resolveSetup({ github: github!, repo, path, env });
    // The pending settings result starts no application and reads no checkout files.
    if (applicationError) throw applicationError;
    const library = parseFlowsFile(await readFile(args.flows!, "utf8"));
    const setupNames = (env.FLOWS_SETUP_ENV ?? "").split(/[\s,]+/).filter(Boolean);
    for (const name of setupNames) if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error(`setup-env name ${name} is not an environment variable name`);
    childEnv(env, setupNames);
    const secrets = configuredSecrets({ env, applicationNames: applicationSettings?.names ?? [], setupNames, library, baseUrl: preview ? "" : baseUrl });
    assertNoConfiguredSecretNames(library, secrets);
    const redact = createConfiguredSecretRedactor(secrets);
    const allowSetup = setupAllowed(env, args["allow-setup"]);
    const scripts = JSON.parse(await readFile("package.json", "utf8").catch(() => "{}")).scripts ?? {};
    spend = createSpend(capFor(setup.settings, "flows"), { allowUncapped: true });
    if (!deps.gateway) await checkSetup({ setup, roles: ["flows_plan", "flows_driver", "flows_diagnosis"] });
    const monitored = monitorInference(createInference({ config: setup.inference, metadata: { source: "codehawk", job: "test-run", repo }, spend, env }), setup);
    const gateway = deps.gateway ?? monitored.client;
    const store = local ? null : deps.store ?? createStore(s3Config(env));
  if (!preview && !local && !(/^\d+$/.test(pull ?? "") && (stage === "run" || botLogin?.endsWith("[bot]")))) throw new Error("PR_NUMBER and CODEHAWK_BOT_LOGIN are required");
  if (preview && prepared) {
    previewTarget = prepared.target;
    baseUrl = previewTarget.origin;
    browserBypass = preview.bypass ? { origin: baseUrl, headers: preview.bypass.headers } : null;
  } else if (preview) {
    let lookup: PreviewLookup;
    try {
      const resolved = await resolvePreviewPull({ github: github!, repo, sha: env.PR_HEAD_SHA!, pull, label: preview.label });
      if (resolved.kind === "skip") { log(`flows: ${resolved.reason}`); return 0; }
      pull = String(resolved.number);
      if (resolved.kind === "fork") {
        await upsertComment(github!, repo, pull, botLogin, forkComment());
        log("flows: refused a pull request from a fork");
        return 1;
      }
      lookup = await pollPreview({ github: github!, repo, sha: env.PR_HEAD_SHA!, config: preview });
    } catch (error) {
      if (!(error instanceof PreviewRequestError)) throw error;
      lookup = { kind: "missing", failedStep: error.step };
    }
    if (lookup.kind === "skip") { log(`flows: ${lookup.reason}`); return 0; }
    if (lookup.kind !== "ready") {
      const body = redact(previewComment({ lookup, sha: env.PR_HEAD_SHA!, config: preview }));
      await upsertComment(github!, repo, pull, botLogin, body);
      log(`flows: ${body.split("\n")[3]}`);
      return 1;
    }
    previewTarget = lookup;
    baseUrl = lookup.origin;
    browserBypass = preview.bypass ? { origin: baseUrl, headers: preview.bypass.headers } : null;
  }
  const outDir = resolve(args["local-out"] ?? ".codehawk-flows");
  if (!inside(cwd, outDir)) throw new Error("local-out must be inside the checkout");
  await mkdir(outDir, { recursive: true });
  const outputRoot = await realpath(outDir);
  if (!inside(await realpath(cwd), outputRoot)) throw new Error("flow output directory must stay inside the checkout");

  let files: FlowFile[] = prepared?.files ?? [];
  if (args["diff-base"] && args["diff-head"]) files = gitFiles(cwd, args["diff-base"], args["diff-head"], env);
  else if (github) files = await prFiles(github, repo, pull);
  const plan = args.library
    ? { flows: library.flows, planned: false, note: "" }
    : await planFlows({ gateway, library, files, log, redact });
  const seen = new Map<string, number>();
  let flows = plan.flows.map((flow) => {
    const n = (seen.get(slug(flow.name)) ?? 0) + 1;
    seen.set(slug(flow.name), n);
    return n === 1 ? flow : { ...flow, name: `${flow.name} (${n})` };
  });
  if (args.only) {
    const wanted = args.only.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    flows = flows.filter((f: { name: string; }) => wanted.some((w) => f.name.toLowerCase().includes(w)));
  }
  flows = orderFlows(flows);
  log(`flows: ${flows.length} to run${plan.planned ? ", chosen for this change" : ""}: ${flows.map((f: { name: unknown; }) => redact(f.name)).join(" | ")}`);

  const results: CompletedReport[] = [];
  let worker: BrowserWorker | undefined;
  let applicationFailed = false;
  let applicationReady = false;
  let closing = false;
  let phase = "application";
  let blockerLogMark = 0;
  let flowRunning = false;
  let activeResult: FlowReport | undefined;
  let runBlocker = "";
  const startContainer = async () => {
    const application = await startApplication({ ...applicationSettings!, cwd, env, exec,
      spawn: (file, argv, options) => {
        const child = spawnProcess(file, argv, options);
        const failed = () => {
          // The active flow still needs the browser worker to finish its recording.
          if (!closing) applicationFailed = true;
        };
        child.once("exit", failed);
        child.once("error", failed);
        return child;
      },
    }).catch((startError) => ({ close: async () => {}, markLogs: () => 0,
      logsSince: (mark: number) => mark === 0 ? startError.applicationLogs ?? [] : [], startError })) as Awaited<ReturnType<typeof startApplication>> & { startError?: Error };
    return application;
  };
  const application = preview ? { close: async () => {}, markLogs: () => 0, logsSince: () => [] } : await startContainer();
  const applicationFailure = () => applicationReady && applicationFailed ? FLOW_APPLICATION_EXIT : undefined;
  const checkApplication = () => { if (applicationFailed) throw new Error(APPLICATION_EXITED); };
  const safeBlockerReason = (error: unknown) => {
    const message = String((error as Error | null)?.message ?? "");
    if (preview && phase === "readiness") return message.startsWith("the preview deployment refused access (HTTP ")
      ? message : "the preview deployment did not become ready";
    if (message === "application did not become ready" || message === APPLICATION_EXITED ||
        message === "application container could not start") return message;
    if (applicationFailed) return APPLICATION_EXITED;
    if (phase === "browser") return "the browser could not be started";
    return "the test environment stopped the browser flow";
  };
  const finishResult = (raw: FlowReport, applicationLogs: { stream: string; text: string }[] = []): CompletedReport => {
    const { consoleErrors = [], networkFailures = [], dir, ...reportFields } = raw;
    const result: FlowReport = { ...redact(reportFields), ...(dir === undefined ? {} : { dir }) };
    const evidence = prepareFlowEvidence({
      history: result.history,
      browser: { consoleErrors, networkFailures },
      applicationLogs,
      redact,
      reason: result.reason,
      stepText: result.stepText,
      url: result.url,
    });
    result.history = evidence.history;
    result.reason = evidence.reason;
    result.stepText = evidence.stepText;
    result.url = evidence.url;
    result.evidence = {
      consoleErrors: evidence.consoleErrors,
      networkFailures: evidence.networkFailures,
      applicationLogs: evidence.applicationLogs,
    };
    result.outcome = classifyFlowResult(result);
    return result as CompletedReport;
  };
  if (application.startError) runBlocker = safeBlockerReason(application.startError);
  try {
    if (!runBlocker) {
      phase = "readiness";
      checkApplication();
      if (preview) await waitForPreview(baseUrl, { ...readiness, headers: preview.bypass?.headers ?? {} });
      else await waitForApplication(baseUrl, { ...readiness, check: checkApplication });
      applicationReady = true;
      phase = "browser";
      const browserOptions = { image: playwrightImage, cwd, env, botPath, spawn: spawnProcess, exec };
      worker = await (deps.startBrowser?.(browserOptions) ?? startBrowserWorker(browserOptions));
      checkApplication();
      await worker.launch();
      phase = "flows";
      for (const flow of flows) {
        checkApplication();
        if (results.some((result) => result.reason === "the spend cap was reached")) {
          results.push(finishResult({ name: flow.name, user: flow.user, why: flow.why ?? "", setup: flow.setup ?? [],
            status: "blocked", step: null, stepText: "", url: "", reason: "the spend cap was reached", history: [],
            consoleErrors: [], networkFailures: [] }));
          continue;
        }
        log(`flows: ${redact(flow.name)} (as ${redact(flow.user)})`);
        blockerLogMark = application.markLogs();
        flowRunning = true;
        activeResult = await runOne({ worker, flow, library, gateway, baseUrl, outDir, log, redact, applicationFailure, ...(browserBypass === undefined ? {} : { bypass: browserBypass }),
          setup: (f) => runSetups({ steps: f.setup!, setups: library.setups, scripts, env, names: setupNames, allowed: allowSetup, cwd, exec: sandboxExec, log }) });
        checkApplication();
        flowRunning = false;
        const result = finishResult(activeResult, application.logsSince(blockerLogMark));
        activeResult = undefined;
        blockerLogMark = application.markLogs();
        log(`flows: ${redact(flow.name)}: ${STATUS_TEXT[result.status]}${result.reason ? `: ${result.reason}` : ""}`);
        results.push(result);
      }
    }
  } catch (error) {
    if ((error as Error | null)?.message === "flow result has an invalid status") throw error;
    runBlocker = safeBlockerReason(error);
  } finally {
    closing = true;
    try { await worker?.close(); }
    finally { await application.close(); }
  }
  if (runBlocker) {
    const first = results.length;
    const firstLogs = application.logsSince(blockerLogMark);
    const crashReason = applicationFailure();
    for (let at = first; at < flows.length; at++) {
      const flow = flows[at]!;
      const observed: Partial<FlowReport> = at === first && activeResult ? activeResult : {};
      let status = "blocked";
      let reason = runBlocker;
      if (crashReason) {
        if (flowRunning && at === first) {
          status = "failed";
          reason = crashReason;
        } else {
          status = "not_run";
          reason = flowRunning ? "Not run because the application exited during an earlier flow." : "Not run because the application exited before this flow started.";
        }
      }
      results.push(finishResult({
        ...observed,
        name: flow.name,
        user: flow.user,
        why: flow.why ?? "",
        setup: flow.setup ?? [],
        status,
        step: observed.step ?? null,
        stepText: observed.stepText ?? "",
        url: observed.url ?? "",
        reason,
        history: observed.history ?? [],
        consoleErrors: observed.consoleErrors ?? [],
        networkFailures: observed.networkFailures ?? [],
      }, at === first ? firstLogs : []));
    }
  }
  for (const result of results) {
    result.diagnosis = await diagnoseFlow({
      gateway,
      result,
      files,
      repo,
      sha: env.PR_HEAD_SHA ?? args["diff-head"] ?? "",
      log,
      redact,
      applicationLogs: preview ? "not_provided" : "captured",
    });
  }

  const prefix = `${repo}/pr-${pull ?? "local"}/${env.GITHUB_RUN_ID ?? Date.now()}-${env.GITHUB_RUN_ATTEMPT ?? 1}`;
  for (const r of results) {
    if (!r.dir) continue;
    if (store) {
      const put = async (name: string, type: string|undefined) => {
        const flowRoot = await realpath(r.dir!);
        const path = await realpath(join(r.dir!, name));
        if (!inside(outputRoot, flowRoot) || !inside(flowRoot, path)) throw new Error("recording path must stay inside the flow output directory");
        return store.put(`${prefix}/${slug(r.name)}/${name}`, await readFile(path), type);
      };
      r.videoUrl = await put("video.webm", "video/webm").catch((e) => (log(`flows: ${redact(e.message)}`), ""));
      r.screenshotUrl = await put("final.png", "image/png").catch((e) => (log(`flows: ${redact(e.message)}`), ""));
    } else {
      const localMedia = async (name: string) => realpath(join(r.dir!, name)).then((path) => inside(outputRoot, path) ? `${slug(r.name)}/${name}` : "", () => "");
      r.videoUrl = await localMedia("video.webm");
      r.screenshotUrl = await localMedia("final.png");
    }
  }
  if (monitored.problem()) throw monitored.problem();
  const spent = spend.spent();
  const body = flowsComment({
    results, spent, cap: spend.cap, repo, sha: env.PR_HEAD_SHA ?? args["diff-head"] ?? "", runUrl: env.RUN_URL ?? "",
    expiresAt: store ? new Date(Date.now() + WEEK_SECONDS * 1000) : null, planned: plan.planned, planNote: plan.note,
    ...(previewTarget ? { target: redact({ origin: previewTarget.origin, environment: previewTarget.environment }) } : {}),
  }) + profileReport(spend);
  const record = { target: previewTarget ? redact({ kind: "preview", origin: previewTarget.origin, environment: previewTarget.environment, deploymentId: previewTarget.deploymentId }) : { kind: "container" }, spent, cap: spend.cap, planned: plan.planned, calls: spend.calls.length, results: results.map(({ dir, ...r }) => r) };
  await writeReports({ outDir, outputRoot, record, body });
  if (stage === "run") await writeFlowReport(reportDir, { body, media: results.flatMap((result) => [result.videoUrl, result.screenshotUrl].filter((url): url is string => Boolean(url))) });
  if (github && stage !== "run") await upsertComment(github, repo, pull, env.CODEHAWK_BOT_LOGIN, body);
  reportSpend(spend, env, log);
  return runBlocker || results.some((result) => result.status !== "passed") ? 1 : 0;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    if (error.kind === "no_settings" && github && env.GITHUB_EVENT_NAME === "pull_request") {
      const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH!, "utf8"));
      const number = event.pull_request?.number;
      if (Number.isSafeInteger(number) && number > 0 && await settingsPending({ github, repo, path, pull: number })) {
        await reportSettingsPending({ github: setupComments(github, repo), repo, pull: number, botLogin: botLogin!, env, log });
        return { skipped: "settings_pending" };
      }
    }
    return reportProblem(error, env, path, setup, spend, "flows").result;
  }
}
