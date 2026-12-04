import { z } from "zod";
import { modelsFor, SETUP_PROVIDERS } from "./model-catalog.ts";
import { CAP_JOBS, CLOUDFLARE, inheritRoute, ROLES, SETTINGS_KEYS, SettingsSchema } from "./settings-schema.ts";
import type { CapJob, Role, Route } from "./settings-schema.ts";

export const SETTINGS_PATH = ".github/codehawk.json";
export const SETTINGS_MAX_BYTES = 64 * 1024;
export interface SetupFormValue {
  provider: string;
  model: string;
  cloudflare?: { account_id: string; gateway_id: string; upstream: "openai" | "anthropic" | "google" };
  jobs: Partial<Record<Role, { model: string }>>;
  caps: Partial<Record<CapJob, number | null>>;
}
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const capsSchema = z.strictObject(Object.fromEntries(CAP_JOBS.map((job) => [job, z.number().finite().positive().max(10000).nullable().optional()])) as Record<CapJob, z.ZodOptional<z.ZodNullable<z.ZodNumber>>>);
export const SetupForm = z.discriminatedUnion("connection", [
  z.strictObject({
    connection: z.undefined().optional(),
    provider: z.enum(SETUP_PROVIDERS), model: z.string(),
    cloudflare: z.strictObject({ account_id: id, gateway_id: id, upstream: z.enum(["openai", "anthropic", "google"]) }).optional(),
    jobs: z.strictObject(Object.fromEntries(ROLES.map((role) => [role, z.strictObject({ model: z.string() }).optional()]))),
    caps: capsSchema,
  }).superRefine((form, ctx) => {
    if ((form.provider === "cloudflare") !== (form.cloudflare !== undefined)) ctx.addIssue({ code: "custom", path: ["cloudflare"], message: "Invalid gateway fields" });
  }),
  z.strictObject({
    connection: z.literal("custom"),
    jobs: z.strictObject(Object.fromEntries(ROLES.map((role) => [role, z.strictObject({ model: z.string().nullable() }).optional()]))),
    caps: capsSchema,
  }),
]);

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
const record = (value: unknown): Record<string, unknown> => object(value) ? value : {};
function fileModels(file: Record<string, unknown>): readonly string[] {
  const provider = typeof file.provider === "string" ? file.provider : "";
  const upstream = typeof file.upstream === "string" ? file.upstream : undefined;
  return modelsFor(provider, upstream);
}
function usesFileConnection(file: Record<string, unknown>, models: readonly string[]): boolean {
  return typeof file.provider === "string" && Boolean(file.provider)
    && typeof file.model === "string" && Boolean(file.model) && !models.includes(file.model);
}
export function serializeSettings(document: Record<string, unknown>): string { return JSON.stringify(document, null, 2) + "\n"; }
type FormError = "invalid_form" | "unknown_model" | "job_not_editable" | "same_confirm_model" | "invalid_settings" | "not_an_object";
export function applySetupForm(existing: unknown, input: unknown): { ok: true; document: Record<string, unknown>; text: string } | { ok: false; error: FormError; field?: string } {
  const fail = (error: FormError, field?: string) => ({ ok: false as const, error, ...(field ? { field } : {}) });
  if (existing !== undefined && !object(existing)) return fail("not_an_object");
  const parsed = SetupForm.safeParse(input);
  if (!parsed.success) return fail("invalid_form", parsed.error.issues[0]?.path.join("."));
  const form = parsed.data;
  const source = record(existing);
  const keep = form.connection === "custom";
  const models = keep ? fileModels(source) : modelsFor(form.provider, form.cloudflare?.upstream);
  if (keep ? !usesFileConnection(source, models) : !models.includes(form.model)) {
    return keep ? fail("invalid_form", "provider") : fail("unknown_model", "model");
  }
  const jobs = record(source.jobs);
  const document = { ...source };
  if (!keep) {
    const baseUrl = form.cloudflare ? `https://gateway.ai.cloudflare.com/v1/${form.cloudflare.account_id}/${form.cloudflare.gateway_id}` : undefined;
    const sameConnection = source.provider === form.provider && (form.provider !== "cloudflare" || (source.base_url === baseUrl && source.upstream === form.cloudflare?.upstream));
    if (!sameConnection) for (const key of ["base_url", "upstream", "credential", "reasoning_effort", "price"]) delete document[key];
    else if (source.model !== form.model) delete document.price;
    document.provider = form.provider;
    document.model = form.model;
    if (form.cloudflare) { document.base_url = baseUrl; document.upstream = form.cloudflare.upstream; }
  }
  const mergedJobs = { ...jobs };
  let editedJob = false;
  let editedWeeklyModel = false;
  for (const role of ROLES) {
    const model = form.jobs[role]?.model;
    if (keep && model === undefined) continue;
    const original = record(jobs[role]);
    if (Object.hasOwn(original, "provider") || (keep && !models.length)) {
      if (model !== undefined) return fail("job_not_editable", `jobs.${role}.model`);
      continue;
    }
    if (typeof model === "string" && !models.includes(model)) return fail("unknown_model", `jobs.${role}.model`);
    if (keep && model === (original.model ?? null)) continue;
    const job = { ...original };
    if (typeof model === "string") {
      if (model !== job.model) delete job.price;
      job.model = model;
    } else { delete job.model; delete job.price; }
    if (Object.keys(job).length) mergedJobs[role] = job;
    else delete mergedJobs[role];
    editedJob = true;
    if (role === "weekly_confirm" || role === "weekly_security" || role === "weekly_bug") editedWeeklyModel = true;
  }
  if (!keep || editedJob) {
    if (Object.keys(mergedJobs).length) document.jobs = mergedJobs;
    else delete document.jobs;
  }
  const caps = keep ? { ...record(source.caps) } : {};
  for (const job of CAP_JOBS) {
    const cap = form.caps[job];
    if (cap === undefined) delete caps[job];
    else caps[job] = cap;
  }
  if (Object.keys(caps).length) document.caps = caps;
  else delete document.caps;
  if ((!keep || editedWeeklyModel) && !Object.hasOwn(record(jobs.weekly_confirm), "provider") && sameConfirmation(document)) {
    return fail("same_confirm_model", "jobs.weekly_confirm.model");
  }
  const managed = Object.fromEntries(SETTINGS_KEYS.filter((key) => Object.hasOwn(document, key)).map((key) => [key, document[key]]));
  const checked = SettingsSchema.safeParse(managed);
  if (!checked.success) return fail("invalid_settings", checked.error.issues[0]?.path.join("."));
  return { ok: true, document, text: serializeSettings(document) };
}

export function formFromSettings(existing: unknown): { form: SetupFormValue | null; connection?: "custom"; locked_roles: Role[]; editable: boolean; reason: null | "not_an_object" } {
  if (existing === undefined) return { form: null, locked_roles: [], editable: true, reason: null };
  if (!object(existing)) return { form: null, locked_roles: [], editable: false, reason: "not_an_object" };
  const jobs = record(existing.jobs);
  const locked = ROLES.filter((role) => Object.hasOwn(record(jobs[role]), "provider"));
  const models = fileModels(existing);
  const keep = usesFileConnection(existing, models);
  const form: SetupFormValue = {
    provider: typeof existing.provider === "string" ? existing.provider : "",
    model: typeof existing.model === "string" ? existing.model : "",
    jobs: keep && !models.length ? {} : Object.fromEntries(ROLES.filter((role) => !locked.includes(role) && typeof record(jobs[role]).model === "string").map((role) => [role, { model: record(jobs[role]).model as string }])),
    caps: Object.fromEntries(CAP_JOBS.filter((job) => Object.hasOwn(record(existing.caps), job)).map((job) => [job, record(existing.caps)[job]])),
  };
  const cf = typeof existing.base_url === "string" && CLOUDFLARE.exec(existing.base_url);
  if (existing.provider === "cloudflare" && cf) form.cloudflare = { account_id: cf[1]!, gateway_id: cf[2]!, upstream: existing.upstream as "openai" | "anthropic" | "google" };
  return { form, ...(keep ? { connection: "custom" } : {}), locked_roles: locked, editable: true, reason: null };
}


export type SettingsCommandChange =
  | { kind: "model"; provider: "openai" | "anthropic" | "google"; model: string }
  | { kind: "model"; provider: "cloudflare"; model: string; cloudflare: { account_id: string; gateway_id: string; upstream: "openai" | "anthropic" | "google" } }
  | { kind: "job"; role: Role; model: string | null }
  | { kind: "cap"; job: CapJob; value: number | null };
type CommandError = "not_an_object" | "no_provider" | "no_model_list" | "unknown_model" | "job_not_editable" | "fallbacks_in_file" | "same_confirm_model" | "invalid_settings";
export type SettingsCommandResult =
  | { ok: true; document: Record<string, unknown>; text: string; warnings: "same_confirm_model"[]; cleared: Role[] }
  | { ok: false; error: CommandError; field?: string; models?: readonly string[] };

function sameConfirmation(document: Record<string, unknown>): boolean {
  const jobs = record(document.jobs);
  const confirm = inheritRoute(document as Route, record(jobs.weekly_confirm) as Route);
  return ["weekly_security", "weekly_bug"].some((role) => {
    const finder = inheritRoute(document as Route, record(jobs[role]) as Route);
    return confirm.provider === finder.provider && confirm.model === finder.model;
  });
}

export function applySettingsCommand(existing: unknown, change: SettingsCommandChange): SettingsCommandResult {
  const fail = (error: CommandError, field?: string, models?: readonly string[]): SettingsCommandResult => ({ ok: false, error, ...(field ? { field } : {}), ...(models ? { models } : {}) });
  if (existing !== undefined && !object(existing)) return fail("not_an_object");
  const document = JSON.parse(JSON.stringify(existing ?? {})) as Record<string, unknown>;
  for (const key of Object.keys(document)) {
    if (!(SETTINGS_KEYS as readonly string[]).includes(key) && /key|token|secret/i.test(key)) return fail("invalid_settings", key);
  }
  const jobs = record(document.jobs);
  const locked = (role: Role) => Object.hasOwn(record(jobs[role]), "provider");
  const cleared: Role[] = [];
  const tidyJob = (role: Role, entry: Record<string, unknown>) => {
    if (Object.keys(entry).length) jobs[role] = entry;
    else delete jobs[role];
    if (Object.keys(jobs).length) document.jobs = jobs;
    else delete document.jobs;
  };
  if (change.kind === "model") {
    const models = modelsFor(change.provider, change.provider === "cloudflare" ? change.cloudflare.upstream : undefined);
    if (!models.includes(change.model)) return fail("unknown_model", "model", models);
    const baseUrl = change.provider === "cloudflare" ? `https://gateway.ai.cloudflare.com/v1/${change.cloudflare.account_id}/${change.cloudflare.gateway_id}` : undefined;
    const sameConnection = document.provider === change.provider && (change.provider !== "cloudflare" || (document.base_url === baseUrl && document.upstream === change.cloudflare.upstream));
    if (!sameConnection) {
      for (const role of ROLES) {
        const fallbacks = record(jobs[role]).fallbacks;
        if (!locked(role) && Array.isArray(fallbacks) && fallbacks.some((f) => !Object.hasOwn(record(f), "provider"))) return fail("fallbacks_in_file", `jobs.${role}.fallbacks`);
      }
      for (const key of ["base_url", "upstream", "credential", "reasoning_effort", "price"]) delete document[key];
    } else if (document.model !== change.model) delete document.price;
    document.provider = change.provider;
    document.model = change.model;
    if (change.provider === "cloudflare") { document.base_url = baseUrl; document.upstream = change.cloudflare.upstream; }
    if (!sameConnection) for (const role of ROLES) {
      const entry = record(jobs[role]);
      if (!locked(role) && Object.hasOwn(entry, "model") && !models.includes(entry.model as string)) {
        delete entry.model;
        delete entry.price;
        cleared.push(role);
        tidyJob(role, entry);
      }
    }
  } else if (change.kind === "job") {
    if (locked(change.role)) return fail("job_not_editable", `jobs.${change.role}`);
    if (!document.provider) return fail("no_provider", "provider");
    const entry = record(jobs[change.role]);
    if (change.model === null) { delete entry.model; delete entry.price; }
    else {
      const models = modelsFor(String(document.provider), document.upstream as string | undefined);
      if (!models.length) return fail("no_model_list", "provider");
      if (!models.includes(change.model)) return fail("unknown_model", `jobs.${change.role}.model`, models);
      if (entry.model !== change.model) delete entry.price;
      entry.model = change.model;
    }
    tidyJob(change.role, entry);
    if (change.role === "weekly_confirm" && change.model !== null && sameConfirmation(document)) return fail("same_confirm_model", "jobs.weekly_confirm.model");
  } else {
    const caps = record(document.caps);
    caps[change.job] = change.value;
    document.caps = Object.fromEntries([...CAP_JOBS.filter((key) => Object.hasOwn(caps, key)), ...Object.keys(caps).filter((key) => !(CAP_JOBS as readonly string[]).includes(key))].map((key) => [key, caps[key]]));
  }
  const managed = Object.fromEntries(SETTINGS_KEYS.filter((key) => Object.hasOwn(document, key)).map((key) => [key, document[key]]));
  const checked = SettingsSchema.safeParse(managed);
  if (!checked.success) {
    const issue = checked.error.issues[0]!;
    return fail("invalid_settings", [...issue.path, ...(issue.code === "unrecognized_keys" ? [issue.keys[0]!] : [])].join("."));
  }
  const warnings: "same_confirm_model"[] = change.kind !== "cap" && document.provider && sameConfirmation(document) ? ["same_confirm_model"] : [];
  return { ok: true, document, text: serializeSettings(document), warnings, cleared };
}
