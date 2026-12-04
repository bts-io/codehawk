import type { FlowPage, BrowserWorker, PageState } from "./browser-types.ts";
import type { FlowAction, Flow, Library, Setups, SignInConfig, TestUser, HistoryEntry, FlowFile } from "./flows-spec.ts";
import type { GatewayClient } from "./gateway.ts";
import type { Redactor } from "./flows-diagnosis.ts";
export interface FlowResult { status: string; step: number | null | undefined; stepText: string | undefined; url: string; reason: string | undefined; history: HistoryEntry[] }
import { SpendCapError } from "./gateway.ts";
import { CONFIGURED_SECRET_MARKER } from "./flows-diagnosis.ts";
import {
  actionProblems, describeAction, diffSummary, driverPrompt, DRIVER_SYSTEM, normaliseSetup, planProblems, planPrompt, PLAN_SYSTEM, totp,
} from "./flows-spec.ts";

export const MAX_ACTIONS = 25;
export const MAX_ACTION_ERRORS = 5;
export const ACTION_TIMEOUT_MS = 10_000;
const AUTH_ROUTE = "**/api/auth/**";

/**
 * A refused sign-in (429) waits as the server asks and is sent again, as the app's own end to end suite does, so a run
 * signs in as often as it needs without loosening the app's limits.
 */
async function waitOutAuthLimit(page: FlowPage, sleep: (ms: number) => unknown, extraHeaders?: (url: string) => Record<string, string>) {
  await page.route(AUTH_ROUTE, async (route) => {
    const extra = extraHeaders?.(route.request().url()) ?? {};
    const hasExtra = Object.keys(extra).length > 0;
    const fetch = () => hasExtra
      ? route.fetch({ timeout: 60_000, headers: { ...route.request().headers(), ...extra }, maxRedirects: 0 })
      : route.fetch({ timeout: 60_000 });
    try {
      let response = await fetch();
      for (let waits = 0; response.status() === 429 && waits < 4; waits++) {
        const headers = response.headers();
        const seconds = Number(headers["x-retry-after"] ?? headers["retry-after"]);
        await sleep(Math.min((Number.isFinite(seconds) && seconds > 0 ? seconds : 10) * 1000 + 250, 15_000));
        response = await fetch();
      }
      await route.fulfill({ response });
    } catch {
      if (hasExtra) await route.abort().catch(() => {});
      else await route.continue().catch(() => {});
    }
  });
}

/** Password, then the authenticator code worked out here, then the signed-in page. No model is asked. */
export async function signIn(page: FlowPage, signInConfig: SignInConfig, user: TestUser, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, extraHeaders }: { sleep?: (ms: number) => unknown; now?: () => number; extraHeaders?: (url: string) => Record<string, string> } = {}) {
  await waitOutAuthLimit(page, sleep, extraHeaders);
  try {
    await page.goto(signInConfig.path, { waitUntil: "networkidle" });
    await page.getByLabel(signInConfig.email_label).fill(user.email);
    await page.getByLabel(signInConfig.password_label, { exact: true }).fill(user.password);
    await page.getByRole("button", { name: signInConfig.submit }).click();
    await page.getByLabel(signInConfig.code_label).waitFor({ timeout: 30_000 });
    await page.getByLabel(signInConfig.code_label).fill(totp(user.totp_secret, { encoding: user.totp_encoding, now: now() }));
    await page.getByRole("button", { name: signInConfig.submit }).click();
    await page.waitForURL((url: { pathname: string; }) => url.pathname === signInConfig.signed_in_path || url.pathname.startsWith(`${signInConfig.signed_in_path}/`), { timeout: 30_000 });
  } finally {
    await page.unroute(AUTH_ROUTE).catch(() => {});
  }
}

function target(page: FlowPage, a: FlowAction) {
  if (a.action === "fill" && a.label) return page.getByLabel(a.label).first();
  if (a.role && a.name) return page.getByRole(a.role, { name: a.name }).first();
  return page.getByText(a.text!).first();
}

/** Carries out one action. Returns what happened, as the model reads it next turn. */
export async function perform(page: FlowPage, a: FlowAction, baseUrl: string) {
  switch (a.action) {
    case "goto": {
      const url = new URL(a.url!, baseUrl);
      if (url.origin !== new URL(baseUrl).origin) throw new Error("goto must stay on the app");
      await page.goto(url.href, { waitUntil: "load", timeout: 60_000 });
      return "ok";
    }
    case "click":
      await target(page, a).click({ timeout: ACTION_TIMEOUT_MS });
      await page.waitForLoadState("load", { timeout: ACTION_TIMEOUT_MS }).catch(() => {});
      return "ok";
    case "fill":
      await target(page, a).fill(a.value!, { timeout: ACTION_TIMEOUT_MS });
      return "ok";
    case "press":
      await page.keyboard.press(a.key!);
      return "ok";
    case "wait":
      await page.waitForTimeout(a.ms!);
      return "ok";
    case "assert_visible": {
      const wanted = a.role && a.name ? page.getByRole(a.role, { name: a.name }) : page.getByText(a.text!).or(page.getByLabel(a.text!));
      try {
        await wanted.first().waitFor({ state: "visible", timeout: ACTION_TIMEOUT_MS });
      } catch {
        const squash = (t: unknown) => String(t).replace(/\s+/g, " ").trim().toLowerCase();
        const shown = squash(await page!.locator("body").innerText({ timeout: ACTION_TIMEOUT_MS }));
        return shown.includes(squash(a.text ?? a.name)) ? "shows" : "does not show";
      }
      return "shows";
    }
    default:
      return "ok";
  }
}

const firstLine = (error: unknown, redact: Redactor) => redact(String((error as Error | null)?.message ?? error)).split("\n")[0]!.replace(/\u001b\[[0-9;]*m/g, "").slice(0, 200);
const containsConfiguredSecretMarker = (value: unknown): boolean => {
  if (typeof value === "string") return value.includes(CONFIGURED_SECRET_MARKER);
  if (Array.isArray(value)) return value.some(containsConfiguredSecretMarker);
  if (value && typeof value === "object") {
    return Object.entries(value).some(([key, entry]) => key.includes(CONFIGURED_SECRET_MARKER) || containsConfiguredSecretMarker(entry));
  }
  return false;
};

/**
 * Follows one flow on an already signed-in page: each turn the model reads the steps, what has happened and the page's
 * accessibility snapshot and picks one action. `done` passes, `fail` fails, anything that stops the loop first
 * (the action cap, repeated action errors, the spend cap, a gateway error) leaves the flow blocked.
 * If the application exits, keep the history and stop driving the browser.
 */
export async function runFlow({ page, worker, flow, gateway, baseUrl, maxActions = MAX_ACTIONS, log = () => {}, redact = (value) => value, applicationFailure = () => undefined }: { page?: FlowPage | undefined; worker?: Pick<BrowserWorker, "readPage" | "perform"> | undefined; flow: Flow; gateway: GatewayClient; baseUrl: string; maxActions?: number; log?: ((message: string) => void) | undefined; redact?: Redactor; applicationFailure?: () => string | undefined }): Promise<FlowResult> {
  gateway = gateway.forRole?.("flows_driver") ?? gateway;
  const history: HistoryEntry[] = [];
  let errors = 0;
  let operationError = false;
  let failedCheck: { step: number; summary: string; historyIndex: number } | undefined;
  let url = worker ? "" : page!.url();
  const readWorkerPage = async () => {
    const state = await worker!.readPage();
    if (!state || ["url", "title", "snapshot"].some((key) => typeof state[key as keyof PageState] !== "string")) throw new Error("browser worker returned an invalid page");
    const clean = redact(state);
    url = clean.url;
    return clean;
  };
  const stop = async (status: string, step: number | null | undefined, reason: string | undefined) => {
    if (worker) await readWorkerPage().catch(() => {});
    return { status, step, stepText: redact(step ? flow.steps[step - 1] : ""), url: redact(worker ? url : page!.url()), reason: redact(reason), history };
  };
  for (let turn = 0; turn < maxActions; turn++) {
    let reason = applicationFailure();
    if (reason) return stop("failed", history.at(-1)?.step ?? null, reason);
    let snapshot = "";
    let title = "";
    try {
      if (worker) ({ snapshot, title } = await readWorkerPage());
      else snapshot = await page!.locator("body").ariaSnapshot({ timeout: ACTION_TIMEOUT_MS });
    } catch (error) {
      if (worker) return stop("blocked", history.at(-1)?.step ?? null, `the browser could not be read: ${firstLine(error, redact)}`);
      snapshot = `[snapshot failed: ${firstLine(error, redact)}]`;
    }
    const prompt = driverPrompt(redact({ flow, history, url: worker ? url : page!.url(), title: worker ? title : await page!.title().catch(() => ""), snapshot }));
    reason = applicationFailure();
    if (reason) return stop("failed", history.at(-1)?.step ?? null, reason);
    let answer;
    try {
      answer = await gateway.completeJson({
        system: DRIVER_SYSTEM, prompt, maxTokens: 1500,
        validate: (v: unknown) => actionProblems(v, flow.steps.length),
      });
    } catch (error) {
      const last = history.at(-1)?.step;
      return stop("blocked", last, error instanceof SpendCapError ? "the spend cap was reached" : `the model could not be asked: ${firstLine(error, redact)}`);
    }
    reason = applicationFailure();
    if (reason) return stop("failed", history.at(-1)?.step ?? null, reason);
    const a = answer.value as FlowAction;
    const cleanAction = redact(a);
    const summary = describeAction(cleanAction);
    log(`  ${redact(flow.name)}: step ${a.step}: ${summary}${cleanAction.note ? ` (${cleanAction.note})` : ""}`);
    if (a.action === "done") {
      history.push({ step: a.step, summary, outcome: "done" });
      const recovered = failedCheck && history.slice(failedCheck.historyIndex + 1)
        .some((entry) => entry.step === failedCheck!.step && entry.outcome === "shows");
      if (failedCheck && !recovered) return stop("failed", failedCheck.step, `${failedCheck.summary}: does not show`);
      return stop("passed", null, "");
    }
    if (a.action === "fail") {
      history.push({ step: a.step, summary, outcome: "failed" });
      return stop("failed", a.step, a.reason);
    }
    try {
      const outcome = worker ? await worker.perform({ action: a, baseUrl }) : await perform(page!, a, baseUrl);
      history.push({ step: a.step, summary, outcome: redact(outcome) });
      if (a.action === "assert_visible" && outcome === "does not show") failedCheck = { step: a.step, summary, historyIndex: history.length - 1 };
      errors = 0;
    } catch (error) {
      operationError = true;
      errors += 1;
      const outcome = `error: ${firstLine(error, redact)}`;
      history.push({ step: a.step, summary, outcome });
      log(`  ${redact(flow.name)}: ${outcome}`);
      if (errors >= MAX_ACTION_ERRORS) return stop("blocked", a.step, `${errors} actions in a row failed, the last: ${firstLine(error, redact)}`);
    }
  }
  if (failedCheck && !operationError) return stop("failed", failedCheck.step, `${failedCheck.summary}: does not show after ${maxActions} actions`);
  return stop("blocked", history.at(-1)?.step ?? null, `no result within ${maxActions} actions`);
}

const comparableFlow = (flow: Flow, setups: Setups | undefined) => ({
  user: flow.user,
  start: flow.start,
  steps: flow.steps,
  setup: normaliseSetup(flow.setup, setups),
});

const sameFlow = (left: Flow, right: Flow, setups: Setups | undefined) => JSON.stringify(comparableFlow(left, setups)) === JSON.stringify(comparableFlow(right, setups));

function distinctPlannedName(name: string, used: Set<string>) {
  const stem = `${name} (planned)`;
  let candidate = stem;
  for (let suffix = 2; used.has(candidate.toLowerCase()); suffix++) candidate = `${stem} ${suffix}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * One model call selects unchanged library flows and may add new flows for this change. A failed plan falls back to the
 * library, so a run always tests something.
 */
export async function planFlows({ gateway, library, files, log = () => {}, redact = (value) => value }: { gateway: GatewayClient; library: Pick<Library, "about" | "flows"> & { users: Record<string, { about?: string }>; setups?: Setups }; files: FlowFile[]; log?: ((message: string) => void) | undefined; redact?: Redactor }) {
  gateway = gateway.forRole?.("flows_plan") ?? gateway;
  if (!files.length) return { flows: library.flows, planned: false, note: "No changed files were found, so the library flows ran." };
  try {
    const answer = await gateway.completeJson({
      system: PLAN_SYSTEM, prompt: planPrompt({ library: redact(library), diff: diffSummary(redact(files)) }), maxTokens: 6000,
      validate: (v) => planProblems(v, library.users, library.setups),
    });
    const redacted = (answer.value as { flows: Flow[] }).flows.some((flow) => containsConfiguredSecretMarker({
      name: flow.name,
      user: flow.user,
      start: flow.start,
      steps: flow.steps,
      setup: flow.setup,
    }));
    if (redacted) {
      log("flows: planning returned a redacted value, running the library");
      return { flows: library.flows, planned: false, note: "Planning returned a redacted value, so the library flows ran." };
    }
    const planned = (answer.value as { flows: Flow[] }).flows.map((flow) => ({ ...flow, setup: normaliseSetup(flow.setup, library.setups) }));
    const libraryByName = new Map(library.flows.map((flow) => [flow.name.trim().toLowerCase(), flow]));
    const selected = new Set();
    const additions: Flow[] = [];
    const usedNames = new Set(library.flows.map((flow) => flow.name.trim().toLowerCase()));
    for (const flow of planned) {
      const baseline = libraryByName.get(flow.name.trim().toLowerCase());
      if (!baseline) {
        additions.push({ ...flow, name: distinctPlannedName(flow.name, usedNames) });
        continue;
      }
      selected.add(baseline);
      if (!sameFlow(flow, baseline, library.setups)) additions.push({ ...flow, name: distinctPlannedName(flow.name, usedNames) });
    }
    return { flows: [...library.flows.filter((flow: unknown) => selected.has(flow)), ...additions], planned: true, note: "" };
  } catch (error) {
    const reason = firstLine(error, redact);
    log(`flows: planning failed, running the library: ${reason}`);
    return { flows: library.flows, planned: false, note: `Choosing flows for this change failed (${reason}), so the library flows ran.` };
  }
}
