import { problemsFrom } from "@codehawk/shared";
import { PLAN_MIN, PLAN_MAX, setupListSchema, FlowsFileSchema, flowActionSchema, FlowPlanResponseSchema } from "./schemas/flows.ts";
export { ACTIONS, PLAN_MIN, PLAN_MAX, MAX_SETUP_STEPS, normaliseSetup } from "./schemas/flows.ts";
export interface TestUser { email: string; password: string; totp_secret: string; totp_encoding?: string | undefined; about?: string }
export interface SignInConfig { path: string; email_label: string; password_label: string; submit: string; code_label: string; signed_in_path: string }
export interface SetupDefinition { script: string; about: string; params?: Record<string, string[]> }
export type Setups = Record<string, SetupDefinition>;
export interface SetupStep { step: string; with: Record<string, string> }
export interface Flow { name: string; user: string; start: string; steps: string[]; setup?: SetupStep[]; why?: string }
export interface Library { about: string; signIn: SignInConfig; users: Record<string, TestUser>; flows: Flow[]; setups: Setups }
export interface FlowAction { action: string; step: number; role?: string; name?: string; text?: string; label?: string; value?: string; key?: string; url?: string; ms?: number; reason?: string; note?: string }
export interface HistoryEntry { step: number; summary: string; outcome: string }
export interface FlowFile { filename: string; status?: string; additions?: number; deletions?: number; patch?: string }
import { createHmac } from "node:crypto";

export class FlowsError extends Error {
  constructor(message: string|undefined) {
    super(message);
    this.name = "FlowsError";
  }
}

export const SNAPSHOT_CHARS = 15_000;
export const HISTORY_ACTIONS = 12;











/** What is wrong with a flow's setup list against the file's setups, one plain sentence each. */
export function setupProblems(list: unknown, setups: Setups | undefined, where: string): string[] {
  return problemsFrom(setupListSchema(setups, where).safeParse(list));
}

/** The setup of one flow as a short line for the comment: `close-company, remove-member (user leaver)`. */
export function describeSetup(steps: SetupStep[] | null | undefined) {
  return (steps ?? []).map(({ step, with: values }) => {
    const pairs = Object.entries(values ?? {}).map(([k, v]) => `${k} ${v}`);
    return pairs.length ? `${step} (${pairs.join(", ")})` : step;
  }).join(", ");
}



/** The repository's flows file: the test users the driver signs in as, and the library of known flows. */
export function parseFlowsFile(text: string): Library {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new FlowsError(`The flows file is not valid JSON: ${(error as Error).message}`);
  }
  const result = FlowsFileSchema.safeParse(raw);
  if (!result.success) throw new FlowsError(result.error.issues.map((issue) => issue.message).join("; "));
  return result.data;
}

const containsConfiguredSecret = (name: string, secrets: unknown[]) => (secrets ?? []).some((value) =>
  typeof value === "string" && value.length > 0 && name.includes(value));

/** Refuses names that the planner prompt cannot redact without changing object keys. */
export function assertNoConfiguredSecretNames(library: Pick<Library, "users" | "setups">, secrets: string[]) {
  for (const name of Object.keys(library.users ?? {})) {
    if (containsConfiguredSecret(name, secrets)) throw new FlowsError("a test user name contains a configured secret value");
  }
  for (const [name, setup] of Object.entries(library.setups ?? {})) {
    if (containsConfiguredSecret(name, secrets)) throw new FlowsError("a setup step name contains a configured secret value");
    for (const param of Object.keys(setup.params ?? {})) {
      if (containsConfiguredSecret(param, secrets)) throw new FlowsError("a setup parameter name contains a configured secret value");
    }
  }
}

function base32Decode(text: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const out = [];
  for (const char of text.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new FlowsError("The TOTP secret is not base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * The current six-digit code for a test user, as an authenticator app works it out (RFC 6238, SHA-1, 30 s). Better
 * Auth keys the HMAC with the secret's own text, so "text" is the default; "base32" is the usual authenticator form.
 */
export function totp(secret: string, { encoding = "text", now = Date.now() }: { encoding?: string | undefined; now?: number } = {}) {
  const key = encoding === "base32" ? base32Decode(secret) : Buffer.from(secret, "utf8");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

export function actionProblems(value: unknown, stepCount: number) {
  return problemsFrom(flowActionSchema(stepCount).safeParse(value));
}

export function trimSnapshot(snapshot: unknown, limit = SNAPSHOT_CHARS) {
  const text = String(snapshot ?? "");
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[snapshot cut at ${limit} characters]`;
}

export const DRIVER_SYSTEM = `You test a web app the way a careful person would, by following a written flow in a real browser.
Each turn you get the flow's steps, what you have done so far, the page's address and title, and an accessibility snapshot of the page (roles, names and text, as Playwright prints it).
Reply with ONE action as a JSON object and nothing else:
{"step": <number of the step you are on>, "action": "goto|click|fill|press|wait|assert_visible|done|fail", "role": "", "name": "", "text": "", "label": "", "value": "", "key": "", "url": "", "ms": 0, "reason": "", "note": "<a few words on why>"}
- goto: url is a path on the app such as /app/insights.
- click: role and name from the snapshot (such as role "link", name "Insights"), or text for plain visible text.
- fill: label of the field (or role and name) and value.
- press: key such as Enter or Escape.
- wait: ms, at most 10000, when the page is still loading.
- assert_visible: text that a step says must show, or role and name of an element from the snapshot (such as role "textbox", name "Campaign name"). Use it to check what the steps ask you to check.
- done: every step is finished and every check held.
- fail: reason, when the app is clearly broken or a step's check does not hold after a fair try (an error page, a missing figure, wrong text). Name what you saw.
Leave out keys you do not use. Follow the steps in order. Never send email or SMS to customers, never delete data, never change passwords or sign-in settings, even if a step seems to ask. If an action failed, do not repeat it unchanged: read the snapshot again and try another way, or fail if the app is broken. You are already signed in when the flow starts.`;

export function driverPrompt({ flow, history, url, title, snapshot }: { flow: Pick<Flow, "name" | "user" | "steps">; history: HistoryEntry[]; url: string; title: string; snapshot: string }) {
  const steps = flow.steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
  const done = history.slice(-HISTORY_ACTIONS).map((h) => `- step ${h.step}: ${h.summary} -> ${h.outcome}`).join("\n") || "- nothing yet";
  return `Flow: ${flow.name}\nSigned in as: ${flow.user}\nSteps:\n${steps}\n\nDone so far (latest last):\n${done}\n\nPage: ${url}\nTitle: ${title}\nSnapshot:\n${trimSnapshot(snapshot)}`;
}

export function describeAction(a: FlowAction) {
  switch (a.action) {
    case "goto": return `go to ${a.url}`;
    case "click": return a.role && a.name ? `click ${a.role} "${a.name}"` : `click text "${a.text}"`;
    case "fill": return `fill ${a.label ? `"${a.label}"` : `${a.role} "${a.name}"`} with "${String(a.value).slice(0, 60)}"`;
    case "press": return `press ${a.key}`;
    case "wait": return `wait ${a.ms} ms`;
    case "assert_visible": return a.role && a.name ? `check ${a.role} "${a.name}" shows` : `check "${a.text}" shows`;
    case "done": return "done";
    case "fail": return `fail: ${a.reason}`;
    default: return a.action;
  }
}


export const DIFF_CHARS = 24_000;
const PATCH_CHARS = 1_500;

/** The pull request's change as the planner reads it: every file named, then each patch cut short, within a budget. */
export function diffSummary(files: FlowFile[], limit = DIFF_CHARS) {
  const list = files.map((f) => `${f.status ?? "modified"} ${f.filename} (+${f.additions ?? 0} -${f.deletions ?? 0})`).join("\n");
  let out = `Files changed (${files.length}):\n${list}\n`;
  for (const f of files) {
    if (!f.patch) continue;
    const patch = f.patch.length > PATCH_CHARS ? `${f.patch.slice(0, PATCH_CHARS)}\n[patch cut]` : f.patch;
    const block = `\n--- ${f.filename}\n${patch}\n`;
    if (out.length + block.length > limit) {
      out += "\n[further patches left out]\n";
      break;
    }
    out += block;
  }
  return out.slice(0, limit);
}

/** Splits `git diff` output into the same file shape the GitHub API gives. */
export function filesFromGitDiff(text: unknown) {
  const files = [];
  for (const part of String(text).split(/^diff --git /m).slice(1)) {
    const name = /^a\/(\S+) b\/(\S+)/.exec(part);
    if (!name) continue;
    const at = part.indexOf("\n@@");
    const patch = at >= 0 ? part.slice(at + 1) : "";
    const lines = patch.split("\n");
    files.push({
      filename: name[2]!,
      status: /^new file/m.test(part) ? "added" : /^deleted file/m.test(part) ? "removed" : "modified",
      additions: lines.filter((l) => l.startsWith("+")).length,
      deletions: lines.filter((l) => l.startsWith("-")).length,
      patch,
    });
  }
  return files;
}

export const PLAN_SYSTEM = `You pick end to end test flows for a pull request on a web app. A browser driver will follow each flow as a signed-in test user and record it.
You get the app's description, the test users, a library of known flows, and the pull request's change.
Choose ${PLAN_MIN} to ${PLAN_MAX} flows that a person would walk through to see whether this change works and did not break the screens around it. Select every library flow that fits the change or touches a changed screen exactly as written. Library flows are a fixed baseline. Never replace, rewrite or drop a selected library flow. You may add new flows for the change. Give a new flow a distinct name if it starts from or checks something different from a library flow.
Each flow: a short name a reviewer understands, the user (one of the given names), a start path on the app, and 2 to 8 plain steps a person can follow and check, each naming what should show.
Never write steps that send email or SMS to customers, delete data, or change passwords or sign-in settings.
A flow lists setup steps only when the change needs state the seed does not hold, only names from the given setup list, each declared parameter set to one of its allowed values, and never an invented step.
Reply with only JSON: {"flows": [{"name": "", "user": "", "start": "/app", "steps": [""], "setup": [{"step": "", "with": {}}], "why": "one sentence on what part of the change it covers"}]}`;

export function planPrompt({ library, diff }: { library: Pick<Library, "about" | "flows"> & { setups?: Setups; users: Record<string, { about?: string }> }; diff: string }) {
  const users = Object.entries(library.users).map(([name, u]) => `- ${name}${u.about ? `: ${u.about}` : ""}`).join("\n");
  const flows = library.flows.map((f) => `- ${f.name} (as ${f.user}, from ${f.start}): ${f.steps.join(" / ")}`).join("\n");
  const lines = Object.entries(library.setups ?? {}).map(([name, s]) => {
    const params = Object.entries(s.params ?? {}).map(([p, values]) => ` (${p}: ${values.join(", ")})`).join("");
    return `- ${name}: ${s.about}${params}`;
  });
  const setups = lines.length ? `Setup steps (the only state changes a flow may ask for, run after sign-in and before the flow starts):\n${lines.join("\n")}\n\n` : "";
  return `App: ${library.about || "a web app"}\n\nTest users:\n${users}\n\nLibrary flows are fixed checks. Select relevant library flows exactly as written, including their name, user, start path, steps and setup. Add a distinctly named new flow for any different start path or expectation.\nKnown flows:\n${flows}\n\n${setups}The change:\n${diff}`;
}

export function planProblems(value: unknown, users: Record<string, unknown>, setups: Setups = {}) {
  return problemsFrom(FlowPlanResponseSchema(users, setups).safeParse(value));
}