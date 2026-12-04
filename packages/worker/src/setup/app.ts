import { Hono } from "hono";
import type { Context } from "hono";
import { setupConfigured } from "./config";
import { cookie, LOGIN_COOKIE, loginCallbackCookie, readCookie, SESSION_COOKIE } from "./cookies";
import { decryptToken, encryptToken, pkceChallenge, randomToken, sha256Hex, timingSafeEqual } from "./crypto";
import { setupError } from "./errors";
import type { SetupErrorCode } from "./errors";
import { revokeUserToken, setupFetch } from "./github";
import type { SessionRecord } from "./session";
import { CAP_JOBS, ROLES, SETTINGS_SECRETS } from "../../../shared/src/settings-schema";
import { MODEL_CATALOG, SETUP_PROVIDERS } from "../../../shared/src/model-catalog";
import { GITHUB_TIMEOUT_MS, headers } from "../github";

export type SetupEnv = { Bindings: Env; Variables: { log: { msg: "setup"; route: string; outcome: string; installation_id?: number } } };
export type SetupContext = Context<SetupEnv>;
export const setupApp = new Hono<SetupEnv>();
export const nowSeconds = () => Math.floor(Date.now() / 1000);
export function refuse(c: SetupContext, code: SetupErrorCode, field?: string): Response {
  c.get("log").outcome = code;
  return setupError(code, field);
}
export async function sessionStub(env: Env, id: string, prefix = "session:") {
  const name = prefix + await sha256Hex(id);
  return { name, stub: env.SETUP_SESSION.get(env.SETUP_SESSION.idFromName(name)) };
}
export async function destroySession(c: SetupContext, id: string): Promise<void> {
  const { stub, name } = await sessionStub(c.env, id);
  const record = await stub.destroy();
  if (record) {
    const token = await decryptToken(record, c.env.CODEHAWK_SESSION_KEY!, name);
    if (!await revokeUserToken(c.env, token)) c.get("log").outcome = "revoke_failed";
  }
}
export async function currentSession(c: SetupContext): Promise<{ id: string; record: SessionRecord; token: string } | null> {
  const id = readCookie(c.req.header("cookie"), SESSION_COOKIE);
  if (!id) return null;
  const { stub, name } = await sessionStub(c.env, id);
  const record = await stub.read({ now: nowSeconds() });
  if (!record) { await destroySession(c, id); return null; }
  return { id, record, token: await decryptToken(record, c.env.CODEHAWK_SESSION_KEY!, name) };
}
export async function mutation(c: SetupContext): Promise<{ session: Awaited<ReturnType<typeof currentSession>>; body: unknown } | Response> {
  if (c.req.header("origin") !== new URL(c.req.url).origin || ![undefined, "same-origin"].includes(c.req.header("sec-fetch-site"))) return refuse(c, "forbidden_origin");
  if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return refuse(c, "invalid_request");
  const reader = c.req.raw.body?.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  if (reader) {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > 16 * 1024) { await reader.cancel(); return refuse(c, "payload_too_large"); }
      chunks.push(chunk.value);
    }
  }
  const session = await currentSession(c);
  if (!session && c.req.path !== "/setup/api/logout") return refuse(c, "signed_out");
  if (session && !timingSafeEqual(c.req.header("x-codehawk-csrf") ?? "", session.record.csrf)) return refuse(c, "csrf_failed");
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return { session, body: JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)) }; }
  catch { return refuse(c, "invalid_request"); }
}

setupApp.use("*", async (c, next) => {
  const leaf = c.req.path.split("/").at(-1) ?? "";
  const route = leaf === "settings" ? (c.req.method === "POST" ? "settings_save" : "settings_read") : ["login", "callback", "session", "repositories", "catalog", "logout"].includes(leaf) ? leaf : "session";
  c.set("log", { msg: "setup", route, outcome: "ok" });
  try {
    const origin = new URL(c.req.url).origin;
    if (!Array.isArray(c.env.SETUP_ORIGINS) || !c.env.SETUP_ORIGINS.includes(origin)) c.res = refuse(c, "not_found");
    else if (!setupConfigured(c.env)) c.res = refuse(c, "setup_not_configured");
    else if (!await c.env.SETUP_IP_LIMITER.limit({ key: "setup:" + (c.req.header("cf-connecting-ip") ?? "unknown") }).then((r) => r.success)) c.res = refuse(c, "setup_rate_limited");
    else if (c.req.method === "OPTIONS") c.res = refuse(c, "method_not_allowed");
    else await next();
  } catch { c.res = refuse(c, "github_error"); }
  for (const [name, value] of Object.entries({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" })) c.header(name, value);
  console.log(c.get("log"));
});
setupApp.onError((_error, c) => refuse(c, "github_error"));
setupApp.notFound((c) => refuse(c, "not_found"));
setupApp.get("/setup/api/login", async (c) => {
  const id = readCookie(c.req.header("cookie"), LOGIN_COOKIE);
  let login = id ? await (await sessionStub(c.env, id, "login:")).stub.readLogin({ now: nowSeconds() }) : null;
  if (!login) {
    const freshId = randomToken();
    login = { state: randomToken(), verifier: randomToken() };
    const { stub } = await sessionStub(c.env, freshId, "login:");
    await stub.startLogin({ ...login, now: nowSeconds() });
    c.header("Set-Cookie", cookie(LOGIN_COOKIE, freshId), { append: true });
    // Initial requests can race before the browser has a cookie. Keep each redirect bound to its own login.
    c.header("Set-Cookie", cookie(await loginCallbackCookie(login.state), freshId), { append: true });
  }
  const { state, verifier } = login;
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({ client_id: c.env.CODEHAWK_APP_CLIENT_ID, redirect_uri: new URL(c.req.url).origin + "/setup/api/callback", state, code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256", allow_signup: "false" }).toString();
  return c.redirect(url.href, 302);
});
setupApp.get("/setup/api/callback", async (c) => {
  const failure = (outcome: string, code: "login_failed" | "login_expired" | "access_denied" = "login_failed") => {
    c.get("log").outcome = outcome;
    return c.redirect(`/setup/?error=${code}`, 303);
  };
  let token: string | undefined;
  let failureOutcome = "session_store";
  try {
    const cookies = c.req.header("cookie");
    const state = c.req.query("state") ?? "";
    const currentId = readCookie(cookies, LOGIN_COOKIE);
    const callbackCookie = state.length === 43 ? await loginCallbackCookie(state) : null;
    const callbackId = callbackCookie ? readCookie(cookies, callbackCookie) : null;
    const id = callbackId ?? currentId;
    if (id === currentId) c.header("Set-Cookie", cookie(LOGIN_COOKIE, "", true), { append: true });
    if (callbackCookie && callbackId) c.header("Set-Cookie", cookie(callbackCookie, "", true), { append: true });
    const login = id ? await (await sessionStub(c.env, id, "login:")).stub.takeLogin({ now: nowSeconds() }) : null;
    if (login && !callbackId) {
      const consumedCookie = await loginCallbackCookie(login.state);
      if (readCookie(cookies, consumedCookie)) c.header("Set-Cookie", cookie(consumedCookie, "", true), { append: true });
    }
    if (c.req.query("error") === "access_denied") return failure("access_denied", "access_denied");
    if (!login) return failure("login_expired", "login_expired");
    const code = c.req.query("code");
    if (!timingSafeEqual(login.state, state)) return failure("state_mismatch");
    if (!code || code.length > 100) return failure("invalid_code");
    failureOutcome = "exchange_error";
    const exchangeHeaders = new Headers(headers(""));
    exchangeHeaders.delete("Authorization");
    exchangeHeaders.set("User-Agent", "codehawk-setup");
    exchangeHeaders.set("Accept", "application/json");
    exchangeHeaders.set("Content-Type", "application/json");
    const exchange = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST", signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), redirect: "manual",
      headers: exchangeHeaders,
      body: JSON.stringify({ client_id: c.env.CODEHAWK_APP_CLIENT_ID, client_secret: c.env.CODEHAWK_APP_CLIENT_SECRET, code, redirect_uri: new URL(c.req.url).origin + "/setup/api/callback", code_verifier: login.verifier }),
    });
    if (exchange.status !== 200) return failure("exchange_status");
    const body = await exchange.json<{ access_token?: unknown; error?: unknown }>();
    if (body.error || typeof body.access_token !== "string" || !body.access_token.startsWith("ghu_")) return failure("exchange_error");
    token = body.access_token;
    failureOutcome = "user_lookup";
    const user = await setupFetch(c.env.GITHUB_API_URL, token, "/user");
    if (user.status !== 200) throw new Error();
    const identity = await user.json<{ login?: unknown; id?: unknown }>();
    if (typeof identity.login !== "string" || !identity.login || typeof identity.id !== "number" || !Number.isSafeInteger(identity.id)) throw new Error();
    failureOutcome = "session_store";
    const old = readCookie(cookies, SESSION_COOKIE);
    if (old) await destroySession(c, old);
    const sessionId = randomToken(), csrf = randomToken();
    const { name, stub } = await sessionStub(c.env, sessionId);
    await stub.create({ ...await encryptToken(token, c.env.CODEHAWK_SESSION_KEY!, name), name, csrf, login: identity.login, userId: identity.id, now: nowSeconds() });
    c.header("Set-Cookie", cookie(SESSION_COOKIE, sessionId), { append: true });
    return c.redirect("/setup/", 303);
  } catch {
    if (token) await revokeUserToken(c.env, token);
    return failure(failureOutcome);
  }
});
setupApp.get("/setup/api/session", async (c) => {
  const session = await currentSession(c);
  return session ? c.json({ login: session.record.login, csrf: session.record.csrf }) : refuse(c, "signed_out");
});
setupApp.get("/setup/api/catalog", (c) => c.json({ providers: SETUP_PROVIDERS, models: MODEL_CATALOG, upstreams: ["openai", "anthropic", "google"], roles: ROLES, cap_jobs: CAP_JOBS, secrets: SETTINGS_SECRETS }));
setupApp.post("/setup/api/logout", async (c) => {
  const parsed = await mutation(c);
  if (parsed instanceof Response) return parsed;
  if (parsed.session) await destroySession(c, parsed.session.id);
  c.header("Set-Cookie", cookie(SESSION_COOKIE, "", true), { append: true });
  return c.body(null, 204);
});

import { listRepositories } from "./repositories";
import { readSettings, saveSettings } from "./settings";
setupApp.get("/setup/api/repositories", listRepositories);
setupApp.get("/setup/api/settings", readSettings);
setupApp.post("/setup/api/settings", saveSettings);
