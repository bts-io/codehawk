import { WorkerEntrypoint } from "cloudflare:workers";
import { setupApp } from "./setup/app";
import { setupConfigured } from "./setup/config";
export { SetupSession } from "./setup/session";
export class SetupApi extends WorkerEntrypoint<Env> {
  override fetch(request: Request) { return setupApp.fetch(request, this.env, this.ctx); }
}
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { appJwt, importAppKey } from "./app-jwt";
import { configuration } from "./configuration";
import { consentAllows } from "./consent";
import { errorResponse } from "./errors";
import type { ErrorCode } from "./errors";
import { checkPull, createNamedToken, createToken, getInstallation, getRepositoryVisibility, readConsent, revokeToken } from "./github";
import { hooks } from "./hooks";
import type { RepositoriesAdded as HookEvent } from "./hooks";
import { verifyOidc } from "./oidc";
import { DeniedInstallations, InstallationLifecycle, RepositoriesRemoved, EXCHANGE_ALLOWLIST, RELATED_LIMIT, RelatedTokenRequest, type RelatedReason, TokenRequest } from "./schemas";

import { RELATED_WORKFLOWS, WORKFLOW_JOBS, trustedWorkflow, workflowSlice } from "./workflows";
import type { OidcClaims } from "./schemas";

export { SetupQueue } from "./setup-queue";
export { TokenGuard } from "./token-guard";

type LogEntry = {
  msg: "exchange" | "related" | "webhook";
  outcome: string;
  repository_id?: string;
  installation_id?: number;
  run_id?: string;
  event_name?: string;
  event?: string;
  delivery?: string;
  action?: string;
  allowed?: number;
  refused?: number;
  queued?: number;
  skipped?: number;
};
type AppEnv = { Bindings: Env; Variables: { log: LogEntry } };
const app = new Hono<AppEnv>();

function refuse(c: Context<AppEnv>, error: ErrorCode, headers?: HeadersInit): Response {
  c.get("log").outcome = error;
  return errorResponse(error, headers);
}

app.use("*", async (c, next) => {
  const exchange = c.req.method === "POST" && c.req.path === "/v1/token";
  const related = c.req.method === "POST" && c.req.path === "/v1/token/related";
  if (related) c.set("log", { msg: "related", outcome: "error" });
  const webhook = c.req.method === "POST" && c.req.path === "/v1/webhook";
  if (exchange) c.set("log", { msg: "exchange", outcome: "error" });
  if (webhook) c.set("log", { msg: "webhook", outcome: "error" });
  await next();
  if (exchange || related || webhook) console.log(c.get("log"));
});

app.onError((_error, c) => {
  if (c.req.path === "/v1/token/related") {
    c.set("log", { msg: "related", outcome: "github_error" });
    return errorResponse("github_error");
  }
  if (c.req.path === "/v1/webhook") {
    c.get("log").outcome = "hook_failed";
    return errorResponse("hook_failed");
  }
  c.set("log", { msg: "exchange", outcome: "error" });
  return errorResponse("github_error");
});

app.get("/", (c) => c.json({
  service: "codehawk-token", ok: true, setup_configured: setupConfigured(c.env),
  configured: /^\d+$/.test(c.env.CODEHAWK_APP_ID ?? "") && Boolean(c.env.CODEHAWK_APP_PRIVATE_KEY) && Boolean(c.env.CODEHAWK_WEBHOOK_SECRET) && DeniedInstallations.safeParse(c.env.CODEHAWK_DENIED_INSTALLATIONS).success,
  paused: c.env.CODEHAWK_DISABLED === "1",
}, 200, { "Cache-Control": "no-store" }));

function positiveInteger(value: string, fallback: number): number {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}


async function installationAdmission(env: Env, claims: OidcClaims, jwt: string, now: number, denied: number[]) {
  const guard = env.TOKEN_GUARD.get(env.TOKEN_GUARD.idFromName("global"));
  const claimed = await guard.claim({ jti: claims.jti, expiresAt: claims.exp, now, repositoryId: claims.repository_id });
  if (!claimed.ok) return { ok: false, error: "replayed_token" } as const;
  if (claimed.cached === null) return { ok: false, error: "not_installed" } as const;
  let id = claimed.cached;
  if (id === undefined) {
    const installation = await getInstallation(env, claims.repository, jwt);
    const parsed = Number(env.INSTALLATION_CACHE_SECONDS);
    const cacheSeconds = env.INSTALLATION_CACHE_SECONDS?.trim() && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 300;
    if (installation.ok || installation.error === "not_installed") {
      await guard.remember({ repositoryId: claims.repository_id, installationId: installation.ok ? installation.id : null, now, cacheSeconds });
    }
    if (!installation.ok) return installation;
    id = installation.id;
  }
  if (denied.includes(id)) return { ok: false, error: "installation_denied", id } as const;
  const parsedLimit = Number(env.RATE_LIMIT_MAX);
  const counted = await guard.count({ installationId: id, now,
    limit: Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 1000 ? parsedLimit : 60,
    windowSeconds: positiveInteger(env.RATE_LIMIT_WINDOW_SECONDS, 60),
  });
  if (!counted.ok) return { ok: false, error: "rate_limited", retryAfter: counted.retryAfter, id } as const;
  return { ok: true, id, guard } as const;
}

app.use("/v1/token", async (c, next) => {
  if (c.req.method === "POST" && c.env.CODEHAWK_DISABLED === "1") return refuse(c, "service_paused");
  await next();
});

app.post("/v1/token", bodyLimit({ maxSize: 16 * 1024, onError: (c) => refuse(c, "payload_too_large") }), async (c) => {
  const now = Math.floor(Date.now() / 1000);
  const env = c.env;
  const config = configuration(env);
  if (!config) {
    return refuse(c, "not_configured");
  }
  const auth = c.req.header("Authorization")?.match(/^Bearer (\S+)$/);
  if (!auth) return refuse(c, "missing_token");
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return refuse(c, "invalid_request");
  }
  const request = TokenRequest.safeParse(body);
  if (!request.success) {
    // Only an otherwise valid repository-only request gets the specific missing-permissions error.
    const repositoryOnly = TokenRequest.omit({ permissions: true }).safeParse(body);
    return refuse(c, repositoryOnly.success ? "permissions_required" : "invalid_request");
  }
  const permissions = Object.entries(request.data.permissions);
  if (!permissions.length) return refuse(c, "permissions_required");
  for (const [name, level] of permissions) {
    if (!Object.hasOwn(EXCHANGE_ALLOWLIST, name) || !EXCHANGE_ALLOWLIST[name]!.some((allowed) => allowed === level)) {
      return refuse(c, "permission_not_allowed");
    }
  }
  const ip = await env.TOKEN_IP_LIMITER.limit({ key: "ip:" + (c.req.header("CF-Connecting-IP") ?? "unknown") });
  if (!ip.success) return refuse(c, "ip_rate_limited", { "Retry-After": "60" });
  const verified = await verifyOidc(auth[1]!, env, now);
  if (!verified.ok) return refuse(c, verified.error);
  const claims = verified.claims;
  Object.assign(c.get("log"), { repository_id: claims.repository_id, run_id: claims.run_id, event_name: claims.event_name });
  if (claims.event_name === "pull_request_target") return refuse(c, "event_not_allowed");
  const trusted = trustedWorkflow(claims, config.releases, WORKFLOW_JOBS, config.repository);
  if (!trusted.ok) return refuse(c, trusted.error);
  const slice = workflowSlice(trusted.workflow, claims.event_name)!;
  if (permissions.some(([name, level]) => !Object.hasOwn(slice, name) || (slice[name] !== "write" && level !== slice[name]))) return refuse(c, "permission_not_allowed");
  let pullNumber: string | undefined;
  if (["pull_request", "pull_request_review", "pull_request_review_comment"].includes(claims.event_name)) {
    if (!["read", "write"].includes(request.data.permissions.pull_requests ?? "")) {
      return refuse(c, "pull_requests_permission_required");
    }
    const match = claims.ref.match(/^refs\/pull\/([1-9]\d{0,9})\/(merge|head)$/);
    if (!match) return refuse(c, "invalid_claims");
    pullNumber = match[1]!;
  }
  if (request.data.repository.toLowerCase() !== claims.repository.toLowerCase()) return refuse(c, "repository_mismatch");
  let key: CryptoKey;
  try {
    key = await importAppKey(env.CODEHAWK_APP_PRIVATE_KEY!);
  } catch {
    return refuse(c, "not_configured");
  }
  const jwt = await appJwt(env.CODEHAWK_APP_ID!, key, now);
  const installation = await installationAdmission(env, claims, jwt, now, config.denied);
  if ("id" in installation) c.get("log").installation_id = installation.id;
  if (!installation.ok) return refuse(c, installation.error, "retryAfter" in installation ? { "Retry-After": String(installation.retryAfter) } : undefined);
  const issued = await createToken(env, installation.id, claims.repository_id, request.data.permissions, jwt);
  if (!issued.ok) {
    if (issued.error === "not_installed") await installation.guard.forgetInstallation(installation.id);
    return refuse(c, issued.error);
  }
  if (pullNumber) {
    const result = await checkPull(env, claims.repository, pullNumber, issued.token);
    if (result !== "same") {
      await revokeToken(env, issued.token);
      return refuse(c, result === "fork" ? "fork_pull_request" : "github_error");
    }
  }
  c.get("log").outcome = "issued";
  return c.json({ token: issued.token, expires_at: issued.expires_at, repository: claims.repository, app_slug: env.CODEHAWK_APP_SLUG || "codehawk-app" }, 200, { "Cache-Control": "no-store" });
});

app.use("/v1/token/related", async (c, next) => {
  if (c.req.method === "POST" && c.env.CODEHAWK_DISABLED === "1") return refuse(c, "service_paused");
  await next();
});

app.post("/v1/token/related", bodyLimit({ maxSize: 16 * 1024, onError: (c) => refuse(c, "payload_too_large") }), async (c) => {
  const now = Math.floor(Date.now() / 1000);
  const env = c.env;
  const config = configuration(env);
  if (!config) {
    return refuse(c, "not_configured");
  }
  const auth = c.req.header("Authorization")?.match(/^Bearer (\S+)$/);
  if (!auth) return refuse(c, "missing_token");
  let body: unknown;
  try { body = await c.req.json(); } catch { return refuse(c, "invalid_request"); }
  const request = RelatedTokenRequest.safeParse(body);
  if (!request.success) return refuse(c, "invalid_request");
  const names = request.data.repositories;
  if (names.length > RELATED_LIMIT) return refuse(c, "too_many_repositories");
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) return refuse(c, "invalid_request");
  const ip = await env.TOKEN_IP_LIMITER.limit({ key: "ip:" + (c.req.header("CF-Connecting-IP") ?? "unknown") });
  if (!ip.success) return refuse(c, "ip_rate_limited", { "Retry-After": "60" });
  const verified = await verifyOidc(auth[1]!, env, now);
  if (!verified.ok) return refuse(c, verified.error);
  const claims = verified.claims;
  const log = c.get("log");
  Object.assign(log, { repository_id: claims.repository_id, run_id: claims.run_id, event_name: claims.event_name });
  if (claims.event_name === "pull_request_target") return refuse(c, "event_not_allowed");
  const trusted = trustedWorkflow(claims, config.releases, RELATED_WORKFLOWS, config.repository);
  if (!trusted.ok) return refuse(c, trusted.error);
  let pullNumber: string | undefined;
  if (["pull_request", "pull_request_review", "pull_request_review_comment"].includes(claims.event_name)) {
    const match = claims.ref.match(/^refs\/pull\/([1-9]\d{0,9})\/(merge|head)$/);
    if (!match) return refuse(c, "invalid_claims");
    pullNumber = match[1]!;
  }
  if (request.data.repository.toLowerCase() !== claims.repository.toLowerCase()) return refuse(c, "repository_mismatch");
  let key: CryptoKey;
  try { key = await importAppKey(env.CODEHAWK_APP_PRIVATE_KEY!); } catch { return refuse(c, "not_configured"); }
  const jwt = await appJwt(env.CODEHAWK_APP_ID!, key, now);
  const installation = await installationAdmission(env, claims, jwt, now, config.denied);
  if ("id" in installation) log.installation_id = installation.id;
  if (!installation.ok) return refuse(c, installation.error, "retryAfter" in installation ? { "Retry-After": String(installation.retryAfter) } : undefined);
  const reasons = new Map<string, RelatedReason>();
  const candidates: string[] = [];
  for (const name of names) {
    if (name.split("/")[0]!.toLowerCase() !== claims.repository_owner.toLowerCase()) {
      reasons.set(name, "other_owner");
    } else if (name.toLowerCase() === claims.repository.toLowerCase()) {
      reasons.set(name, "same_repository");
    } else {
      const target = await getInstallation(env, name, jwt);
      if (!target.ok && target.error === "github_error") return refuse(c, "github_error");
      if (!target.ok || target.id !== installation.id) reasons.set(name, "not_installed");
      else candidates.push(name);
    }
  }
  const allowed: string[] = [];
  const respond = (issued: { token: string; expires_at: string } | null) => {
    const refused = names.filter((name) => reasons.has(name)).map((repository) => ({ repository, reason: reasons.get(repository)! }));
    Object.assign(log, { allowed: allowed.length, refused: refused.length, outcome: issued ? "issued" : "none_allowed" });
    return c.json({ token: issued?.token ?? null, expires_at: issued?.expires_at ?? null, repository: claims.repository, allowed, refused },
      200, { "Cache-Control": "no-store" });
  };
  if (!candidates.length) return respond(null);
  // A is always covered so both visibility flags come from the installation-scoped repository API.
  const probeRepos = [claims.repository, ...candidates].map((name) => name.split("/")[1]!);
  const probePermissions: Record<string, string> = pullNumber ? { contents: "read", pull_requests: "read" } : { contents: "read" };
  const probe = await createNamedToken(env, installation.id, probeRepos, probePermissions, jwt);
  if (!probe) return refuse(c, "github_error");
  try {
    if (pullNumber) {
      const result = await checkPull(env, claims.repository, pullNumber, probe.token);
      if (result !== "same") return refuse(c, result === "fork" ? "fork_pull_request" : "github_error");
    }
    const caller = await getRepositoryVisibility(env, claims.repository, probe.token);
    if (!caller) return refuse(c, "github_error");
    for (const name of candidates) {
      const target = await getRepositoryVisibility(env, name, probe.token);
      if (!target) return refuse(c, "github_error");
      if (target.private && !caller.private) {
        reasons.set(name, "private_to_public");
        continue;
      }
      const consent = await readConsent(env, name, probe.token);
      if (!consent.ok && "error" in consent) return refuse(c, consent.error);
      const result = consent.ok ? consentAllows(consent.text, claims.repository) : consent.reason;
      if (result === "allowed") allowed.push(name);
      else reasons.set(name, result);
    }
    if (!allowed.length) return respond(null);
    const issued = await createNamedToken(env, installation.id, allowed.map((name) => name.split("/")[1]!), { contents: "read" }, jwt);
    return issued ? respond(issued) : refuse(c, "github_error");
  } finally {
    await revokeToken(env, probe.token);
  }
});

async function verifySignature(secret: string, body: ArrayBuffer, header: string | undefined): Promise<boolean> {
  if (!header?.startsWith("sha256=")) return false;
  const hex = header.slice(7);
  if (hex.length !== 64 || !/^[0-9a-fA-F]+$/.test(hex)) return false;
  const signature = new Uint8Array(32);
  for (let i = 0; i < signature.length; i++) signature[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, body);
}

const webhookLimit = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => refuse(c, "payload_too_large") });
const standardWebhookLimit = webhookLimit(1024 * 1024);
const installWebhookLimit = webhookLimit(25_000_000);
app.post("/v1/webhook", async (c, next) => {
  const ip = await c.env.TOKEN_IP_LIMITER.limit({ key: "ip:" + (c.req.header("CF-Connecting-IP") ?? "unknown") });
  if (!ip.success) return refuse(c, "ip_rate_limited", { "Retry-After": "60" });
  const event = c.req.header("X-GitHub-Event");
  return (event === "installation" || event === "installation_repositories" ? installWebhookLimit : standardWebhookLimit)(c, next);
}, async (c) => {
  if (!c.env.CODEHAWK_WEBHOOK_SECRET) return refuse(c, "not_configured");
  const raw = await c.req.arrayBuffer();
  if (!await verifySignature(c.env.CODEHAWK_WEBHOOK_SECRET, raw, c.req.header("X-Hub-Signature-256"))) {
    return refuse(c, "invalid_signature");
  }
  const log = c.get("log");
  log.event = c.req.header("X-GitHub-Event") ?? "";
  log.delivery = c.req.header("X-GitHub-Delivery") ?? "";
  if (log.event === "ping") {
    log.outcome = "pong";
    return c.json({ ok: true });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return refuse(c, "invalid_request");
  }
  const action = payload && typeof payload === "object" && "action" in payload ? payload.action : undefined;
  if (typeof action === "string") log.action = action;
  const addition = (log.event === "installation" && action === "created") || (log.event === "installation_repositories" && action === "added");
  if (!addition && raw.byteLength > 1024 * 1024) return refuse(c, "payload_too_large");
  let event: HookEvent | undefined;
  if (addition) {
    if (!/^[0-9A-Fa-f-]{1,64}$/.test(log.delivery)) return refuse(c, "invalid_request");
    const parsed = InstallationLifecycle.safeParse(payload);
    if (!parsed.success) return refuse(c, "invalid_request");
    event = { reason: log.event === "installation" ? "installation_created" : "repositories_added", installationId: parsed.data.installation.id };
  }
  if ((log.event === "installation" && ["deleted", "suspend", "unsuspend", "new_permissions_accepted"].includes(String(action))) ||
      (log.event === "installation_repositories" && action === "removed")) {
    const parsed = InstallationLifecycle.safeParse(payload);
    if (!parsed.success) return refuse(c, "invalid_request");
    const removed = log.event === "installation_repositories" ? RepositoriesRemoved.safeParse(payload) : undefined;
    if (removed && !removed.success) return refuse(c, "invalid_request");
    const guard = c.env.TOKEN_GUARD.get(c.env.TOKEN_GUARD.idFromName("global"));
    await guard.forgetInstallation(parsed.data.installation.id);
    const queue = c.env.SETUP_QUEUE.get(c.env.SETUP_QUEUE.idFromName("global"));
    if (removed?.success) {
      await queue.cancel({ installationId: parsed.data.installation.id, repositoryIds: removed.data.repositories_removed.map((r) => r.id) });
    } else if (action === "deleted" || action === "suspend") await queue.cancel({ installationId: parsed.data.installation.id });
    log.installation_id = parsed.data.installation.id;
    log.outcome = "forgotten";
    return c.json({ ok: true, handled: true }, 202);
  }
  if (!event) {
    log.outcome = "ignored";
    return c.json({ ok: true, handled: false }, 202);
  }
  log.installation_id = event.installationId;
  try {
    const result = await hooks.onRepositoriesAdded(c.env, event, { delivery: log.delivery });
    if (result) {
      log.queued = result.queued;
      log.skipped = Object.values(result.skipped).reduce((sum, count) => sum + count, 0);
      if (result.duplicate) {
        log.outcome = "duplicate";
        return c.json({ ok: true, handled: false }, 202);
      }
    }
  } catch {
    return refuse(c, "hook_failed");
  }
  log.outcome = "handled";
  return c.json({ ok: true, handled: true }, 202);
});

app.notFound(() => errorResponse("not_found"));
export default {
  fetch: app.fetch,
  scheduled: async (_controller: ScheduledController, env: Env) => {
    await env.SETUP_QUEUE.get(env.SETUP_QUEUE.idFromName("global")).startSweep(Math.floor(Date.now() / 1000));
  },
};
