import { z } from "zod";
import { problemsFrom } from "@codehawk/shared";
import type { Flow, FlowAction, Library, Setups, SetupStep, TestUser } from "../flows-spec.ts";

export const ACTIONS = ["goto", "click", "fill", "press", "wait", "assert_visible", "done", "fail"];
const SIGN_IN_DEFAULTS = {
  path: "/sign-in",
  email_label: "Email",
  password_label: "Password",
  submit: "Sign in",
  code_label: "Six-digit code",
  signed_in_path: "/app",
};
const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isPath = (v: unknown) => isText(v) && v.startsWith("/") && !v.startsWith("//");
export const MAX_SETUP_STEPS = 3;
const MAX_SETUPS = 20;
const SETUP_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const SETUP_SCRIPT = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,99}$/;
const PARAM_NAME = /^[a-z][a-z0-9_]{0,29}$/;
const PARAM_VALUE = /^[A-Za-z0-9_.@-]{1,60}$/;
const isObject = (v: unknown): v is Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v)) as boolean;
export const PLAN_MIN = 3;
export const PLAN_MAX = 5;

/** Every flow's setup in one shape: a list of { step, with }, params in the step's declared order when known. */
export function normaliseSetup(list: unknown, setups: Setups = {}): SetupStep[] {
  if (!Array.isArray(list)) return [];
  return list.map((entry) => {
    const step = typeof entry === "string" ? entry : entry?.step;
    const given = typeof entry === "string" ? {} : { ...(entry?.with ?? {}) };
    const declared = Object.keys(setups[step]?.params ?? {});
    const ordered = Object.fromEntries([...declared.filter((k) => k in given), ...Object.keys(given).filter((k) => !declared.includes(k))].map((k) => [k, given[k]]));
    return { step, with: ordered };
  });
}

export function setupListSchema(setups: Setups | undefined, where: string) {
  return z.unknown().superRefine((list, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });

  if (list === undefined) return;
  if (!Array.isArray(list)) return problem(`${where} must be a list of setup steps`);
  if (list.length > MAX_SETUP_STEPS) problem(`${where} has more than ${MAX_SETUP_STEPS} steps, at most ${MAX_SETUP_STEPS} are allowed`);
  const seen = new Set();
  list.forEach((entry, i) => {
    const at = `${where}[${i}]`;
    if (typeof entry !== "string" && !isObject(entry)) return problem(`${at} must be a step name or { step, with }`);
    if (isObject(entry)) {
      const extra = Object.keys(entry).filter((k) => k !== "step" && k !== "with");
      if (extra.length) problem(`${at} has unknown keys: ${extra.join(", ")}`);
      if (entry.with !== undefined && !isObject(entry.with)) problem(`${at}.with must be an object`);
    }
    const step = typeof entry === "string" ? entry : entry.step as string;
    const definition = Object.hasOwn(setups ?? {}, step) ? setups![step] : undefined;
    if (!definition) return problem(`${at} names setup step "${step}", which the flows file does not list`);
    if (seen.has(step)) problem(`${at} uses setup step "${step}" twice`);
    seen.add(step);
    const given = isObject(entry) && isObject(entry.with) ? entry.with : {};
    const declared = definition.params ?? {};
    for (const name of Object.keys(declared)) {
      if (!(name in given)) problem(`${at} setup step "${step}" needs parameter "${name}"`);
      else if (!declared[name]!.includes(given[name] as string)) problem(`${at} setup step "${step}" parameter "${name}" cannot be "${given[name]}", allowed: ${declared[name]!.join(", ")}`);
    }
    for (const name of Object.keys(given)) if (!(name in declared)) problem(`${at} setup step "${step}" has no parameter "${name}"`);
  });


  });
}

const SetupsSchema = z.unknown().superRefine((raw, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });

  if (raw === undefined) return;
  if (!isObject(raw)) return problem("setups must be an object of named setup steps");
  const names = Object.keys(raw);
  if (names.length > MAX_SETUPS) problem(`setups has more than ${MAX_SETUPS} entries`);
  for (const name of names) {
    const at = `setups.${name}`;
    const def = raw[name];
    if (!SETUP_NAME.test(name)) problem(`${at}: the name must be lower case letters, digits and dashes`);
    if (!isObject(def)) { problem(`${at} is not an object`); continue; }
    const extra = Object.keys(def).filter((k) => !["script", "about", "params"].includes(k));
    if (extra.length) problem(`${at} has unknown keys: ${extra.join(", ")}`);
    if (typeof def.script !== "string" || !SETUP_SCRIPT.test(def.script)) problem(`${at}.script must be an npm script name`);
    if (!isText(def.about)) problem(`${at}.about is missing`);
    if (def.params === undefined) continue;
    if (!isObject(def.params)) { problem(`${at}.params must be an object`); continue; }
    for (const [param, values] of Object.entries(def.params)) {
      if (!PARAM_NAME.test(param)) problem(`${at}.params: "${param}" is not a valid parameter name`);
      if (!Array.isArray(values) || !values.length || values.length > 20) problem(`${at}.params.${param} must be a list of 1 to 20 allowed values`);
      else for (const value of values) if (typeof value !== "string" || !PARAM_VALUE.test(value)) problem(`${at}.params.${param} has a value that is not allowed: "${value}"`);
    }
  }


});

function flowSchema(users: Record<string, unknown>, where: string, setups: Setups) {
  return z.unknown().superRefine((flow, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });

  if (!flow || typeof flow !== "object") return problem(`${where} is not an object`);
  if (!isText((flow as Record<string, unknown>).name)) problem(`${where}.name is missing`);
  if (!users[(flow as Record<string, unknown>).user as string]) problem(`${where}.user "${(flow as Record<string, unknown>).user}" is not one of ${Object.keys(users).join(", ")}`);
  if (!isPath((flow as Record<string, unknown>).start)) problem(`${where}.start must be a path on the app, such as /app`);
  if (!Array.isArray((flow as Record<string, unknown>).steps) || !((flow as Record<string, unknown>).steps as unknown[]).length || !((flow as Record<string, unknown>).steps as unknown[]).every(isText)) problem(`${where}.steps must be a list of plain sentences`);
  else if (((flow as Record<string, unknown>).steps as unknown[]).length > 12) problem(`${where} has more than 12 steps`);
  for (const message of problemsFrom(setupListSchema(setups, `${where}.setup`).safeParse((flow as Record<string, unknown>).setup))) problem(message);


  });
}

export const FlowsFileSchema = z.unknown().superRefine((input, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });
  const raw = input as Record<string, unknown> | null;
  const users = raw?.users;
  if (!users || typeof users !== "object" || !Object.keys(users).length) { problem("The flows file needs at least one user"); return; }
  for (const [name, user] of Object.entries(users as Record<string, TestUser>)) {
    if (!isText(user?.email) || !isText(user?.password) || !isText(user?.totp_secret)) {
      problem(`User "${name}" needs email, password and totp_secret`); return;
    }
    if (user.totp_encoding !== undefined && !["text", "base32"].includes(user.totp_encoding)) {
      problem(`User "${name}" totp_encoding must be "text" or "base32"`); return;
    }
  }
  if (!Array.isArray(raw!.flows) || !raw.flows.length) { problem("The flows file needs at least one flow"); return; }
  const listProblems = problemsFrom(SetupsSchema.safeParse(raw!.setups));
  if (listProblems.length) { problem(listProblems.join("; ")); return; }
  const setups = raw.setups ?? {};
  const problems = raw.flows.flatMap((flow: unknown, i: number) => problemsFrom(flowSchema(users as Record<string, unknown>, `flows[${i}]`, setups as Setups).safeParse(flow)));
  if (problems.length) problem(problems.join("; "));

}).transform((input) => {
  const raw = input as { about?: unknown; sign_in?: unknown; users: Record<string, TestUser>; flows: Flow[]; setups?: Setups };
  const users = raw.users;
  const setups = raw.setups ?? {};
  const signIn = { ...SIGN_IN_DEFAULTS, ...((raw.sign_in ?? {}) as object) };
  return { about: isText(raw.about) ? raw.about : "", signIn, users, flows: raw.flows.map((flow: Flow) => ({ ...flow, setup: normaliseSetup(flow.setup, setups) })), setups } as Library;

});

export function flowActionSchema(stepCount: number) {
  return z.unknown().superRefine((value, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });

  if (!value || typeof value !== "object" || Array.isArray(value)) return problem("the answer must be one JSON object");
  if (!ACTIONS.includes((value as FlowAction).action)) problem(`action must be one of ${ACTIONS.join(", ")}`);
  if (!Number.isInteger((value as FlowAction).step) || (value as FlowAction).step < 1 || (value as FlowAction).step > stepCount) problem(`step must be the number of the step being worked on, 1 to ${stepCount}`);
  switch ((value as FlowAction).action) {
    case "goto":
      if (!isPath((value as FlowAction).url)) problem("goto needs url, a path on the app starting with /");
      break;
    case "click":
      if (!(isText((value as FlowAction).role) && isText((value as FlowAction).name)) && !isText((value as FlowAction).text)) problem("click needs role and name, or text");
      break;
    case "fill":
      if (!isText((value as FlowAction).label) && !(isText((value as FlowAction).role) && isText((value as FlowAction).name))) problem("fill needs label, or role and name");
      if (typeof (value as FlowAction).value !== "string") problem("fill needs value");
      break;
    case "press":
      if (!isText((value as FlowAction).key)) problem("press needs key");
      break;
    case "wait":
      if (!(Number.isFinite((value as FlowAction).ms) && (value as FlowAction).ms! > 0 && (value as FlowAction).ms! <= 10_000)) problem("wait needs ms, at most 10000");
      break;
    case "assert_visible":
      if (!isText((value as FlowAction).text) && !(isText((value as FlowAction).role) && isText((value as FlowAction).name))) problem("assert_visible needs text, or role and name");
      break;
    case "fail":
      if (!isText((value as FlowAction).reason)) problem("fail needs reason");
      break;
  }


  });
}

export function FlowPlanResponseSchema(users: Record<string, unknown>, setups: Setups = {}) {
  return z.unknown().superRefine((value, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });

  if (!Array.isArray((value as { flows?: unknown } | null)?.flows)) return problem('the answer needs a "flows" list');
  if ((value as { flows: unknown[] }).flows.length < PLAN_MIN || (value as { flows: unknown[] }).flows.length > PLAN_MAX) problem(`choose ${PLAN_MIN} to ${PLAN_MAX} flows`);
  (value as { flows: unknown[] }).flows.forEach((flow, i) => {
    for (const message of problemsFrom(flowSchema(users, `flows[${i}]`, setups).safeParse(flow))) problem(message);
  });


  });
}

function exactRecord(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!isObject(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || keys.some((key: PropertyKey) => !Object.hasOwn(value, key))) return false;
  return own.every((key) => typeof key === "string" && keys.includes(key) && Object.getOwnPropertyDescriptor(value, key)?.enumerable &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value"));
}
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export function FlowDiagnosisResponseSchema(allowedLines: Map<string, Set<number | null>>) {
  return z.custom<Record<string, unknown>>((value) => exactRecord(value, ["status", "summary", "citations"]), "the answer must have exactly status, summary, and citations")
    .pipe(z.custom<Record<string, unknown>>().superRefine((answer, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });

  if (!["supported", "inconclusive"].includes(answer.status as string)) problem("status must be supported or inconclusive");
  if (typeof answer.summary !== "string" || answer.summary.trim().length < 1 || answer.summary.length > 600) problem("summary must be 1 to 600 characters");
  if (!Array.isArray(answer.citations)) return problem("citations must be an array");
  if (answer.status === "supported" && (answer.citations.length < 1 || answer.citations.length > 3)) problem("supported needs 1 to 3 citations");
  if (answer.status === "inconclusive" && answer.citations.length !== 0) problem("inconclusive needs no citations");
  for (const citation of answer.citations) {
    if (!exactRecord(citation, ["path", "startLine", "endLine", "basis"])) {
      problem("each citation must have exactly path, startLine, endLine, and basis");
      continue;
    }
    if (typeof citation.basis !== "string" || citation.basis.trim().length < 1 || citation.basis.length > 400) problem("citation basis must be 1 to 400 characters");
    if (typeof citation.path !== "string" || !allowedLines.has(citation.path)) {
      problem("citation path was not prompted");
      continue;
    }
    if (!integer(citation.startLine) || !integer(citation.endLine) || (citation.startLine as number) > (citation.endLine as number) || (citation.endLine as number) - (citation.startLine as number) + 1 > 20) {
      problem("citation range must cover 1 to 20 positive lines");
      continue;
    }
    const allowed = allowedLines.get(citation.path)!;
    for (let line = citation.startLine; line <= citation.endLine; line++) {
      if (!allowed.has(line)) { problem("citation range must contain only prompted added lines"); break; }
    }
  }


  }));
}

