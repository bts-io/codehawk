import { z } from "zod";
export const ROLES = Object.freeze([
  "pr_review", "pr_summary", "pr_reply", "weekly_security", "weekly_bug", "weekly_confirm",
  "fix_issues", "flows_plan", "flows_driver", "flows_diagnosis",
]);

/** The trusted endpoint policy, also used when copying the validated document. */
export function endpoint(value: unknown): string | null {
  if (typeof value !== "string" || /[\s\x00-\x20\x7f-\x9f\\%?#]/u.test(value)) return null;
  const match = /^https:\/\/([^/]+)(\/.*)?$/i.exec(value);
  if (!match || !/^[A-Za-z0-9.-]+(?::443)?$/.test(match[1]!)) return null;
  const segments = (match[2] ?? "").split("/").slice(1);
  while (segments.at(-1) === "") segments.pop();
  if (segments.some((part) => !/^[A-Za-z0-9._~-]+$/.test(part) || part === "." || part === "..")) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const hostname = url.hostname.toLowerCase();
  const labels = hostname.split(".");
  if (url.username || url.password || url.port || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.length > 253 || labels.length < 2
    || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    || /(?:^|\.)(?:localhost|local|internal)$/.test(hostname)) return null;
  return url.href.replace(/\/+$/, "");
}

export const SETTINGS_KEYS = ["provider", "model", "base_url", "upstream", "credential", "reasoning_effort", "price", "jobs", "caps"] as const;
export const PROVIDERS = ["openai", "anthropic", "google", "openai-compatible", "cloudflare"] as const;
export const CAP_JOBS = ["pr_review", "pr_reply", "weekly", "fix_issues", "fix_issues_per_issue", "flows"] as const;
export const CLOUDFLARE = /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/?$/;
const model = z.string().max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);
const positive = z.custom<number>((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
const RouteSchema = z.strictObject({
  provider: z.enum(PROVIDERS).optional(), base_url: z.string().optional(), upstream: z.enum(["openai", "anthropic", "google"]).optional(),
  credential: z.custom<number>((v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 8).optional(),
  model: model.optional(), reasoning_effort: z.enum(["", "minimal", "low", "medium", "high"]).optional(),
  price: z.strictObject({ input: positive, output: positive }).optional(),
});
export type Route = z.infer<typeof RouteSchema>;
export function inheritRoute(parent: Route, child: Route, fallback = false): Route {
  const inherits = child.provider === undefined;
  const connection = inherits ? parent : child;
  return {
    ...child, provider: connection.provider, base_url: connection.base_url, upstream: connection.upstream, credential: connection.credential, model: child.model ?? parent.model,
    reasoning_effort: child.reasoning_effort ?? (!fallback && inherits ? parent.reasoning_effort : undefined),
    price: child.price ?? (!fallback && inherits && child.model === undefined ? parent.price : undefined),
  };
}
const JobSchema = RouteSchema.extend({ fallbacks: z.array(RouteSchema.extend({ model })).max(8).optional() });
export const SettingsSchema = RouteSchema.extend({
  jobs: z.strictObject(Object.fromEntries(ROLES.map((r) => [r, JobSchema.optional()]))).optional(),
  caps: z.strictObject(Object.fromEntries(CAP_JOBS.map((j) => [j, z.union([positive, z.null()]).optional()]))).optional(),
}).superRefine((settings, ctx) => {
  const problem = (path: (string | number)[]) => ctx.addIssue({ code: "custom", path, message: "Invalid setting" });
  if (settings.provider && !settings.model) problem(["model"]);
  if (settings.model && !settings.provider) problem(["provider"]);
  const check = (route: Route, path: (string | number)[]) => {
    if (!route.provider) return;
    if (route.provider === "openai-compatible") {
      if (!endpoint(route.base_url)) problem([...path, "base_url"]);
      if (route.upstream !== undefined) problem([...path, "upstream"]);
    } else if (route.provider === "cloudflare") {
      if (!CLOUDFLARE.test(route.base_url ?? "")) problem([...path, "base_url"]);
      if (!route.upstream) problem([...path, "upstream"]);
    } else {
      if (route.base_url !== undefined) problem([...path, "base_url"]);
      if (route.upstream !== undefined) problem([...path, "upstream"]);
    }
  };
  check(settings, []);
  for (const role of ROLES) {
    const job = settings.jobs?.[role];
    if (!job) continue;
    const route = inheritRoute(settings, job);
    check(route, ["jobs", role]);
    job.fallbacks?.forEach((fallback, i) => check(inheritRoute(route, fallback, true), ["jobs", role, "fallbacks", i]));
  }
});

export const SETTINGS_SECRETS = Object.freeze({ openai: "CODEHAWK_OPENAI_API_KEY", anthropic: "CODEHAWK_ANTHROPIC_API_KEY", google: "CODEHAWK_GOOGLE_API_KEY", "openai-compatible": "CODEHAWK_GATEWAY_TOKEN", cloudflare: "CODEHAWK_GATEWAY_TOKEN" });
export type Role = typeof ROLES[number];
export type CapJob = typeof CAP_JOBS[number];
