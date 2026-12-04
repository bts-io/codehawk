import { ERRORS } from "../src/errors";
import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { nowSeconds, sessionStub } from "../src/setup/app";
import { decryptToken, encryptToken, randomToken, sha256Hex } from "../src/setup/crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API, call, captureLogs } from "./helpers";
import { CLIENT_ID, ORIGIN, REPO, cookieFrom, fakeSetupGithub, post, setupCall, signIn } from "./setup-fake";

afterEach(() => vi.restoreAllMocks());

const FORM = { provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" } }, caps: { pr_review: 1 } };

async function sessionFixture() {
  const session = randomToken(), csrf = randomToken(), token = "ghr_session_fixture";
  const { stub, name } = await sessionStub(env, session);
  const encrypted = await encryptToken(token, env.CODEHAWK_SESSION_KEY!, name);
  await stub.create({ ...encrypted, name, csrf, login: "octocat", userId: 71, now: nowSeconds() });
  return { session, csrf, token };
}

function attributes(res: Response, name: string) {
  const line = res.headers.getSetCookie().find((l) => l.startsWith(`${name}=`));
  return line?.split(";").slice(1).map((p) => p.trim()) ?? [];
}

function cookiesAfter(...responses: Response[]): RequestInit {
  const cookies = new Map<string, string>();
  for (const response of responses) {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split("; ");
      const name = pair!.split("=")[0]!;
      if (attributes.includes("Max-Age=0")) cookies.delete(name);
      else cookies.set(name, pair!);
    }
  }
  return { headers: { cookie: [...cookies.values()].join("; ") } };
}

describe("setup sign-in", () => {
  it("login redirects to GitHub with state and an S256 PKCE challenge, and sets a Lax login cookie", async () => {
    fakeSetupGithub();
    const res = await setupCall("/setup/api/login?redirect=https://evil.example");
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/setup/api/callback`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("allow_signup")).toBe("false");
    expect(cookieFrom(res, "__Host-codehawk-login")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(attributes(res, "__Host-codehawk-login")).toEqual(expect.arrayContaining(["Path=/", "Secure", "HttpOnly", "SameSite=Lax", "Max-Age=600"]));
    expect(attributes(res, "__Host-codehawk-login").some((a) => a.startsWith("Domain"))).toBe(false);
  });

  it("requests without a login cookie get a fresh state and challenge", async () => {
    fakeSetupGithub();
    const a = new URL((await setupCall("/setup/api/login")).headers.get("location")!);
    const b = new URL((await setupCall("/setup/api/login")).headers.get("location")!);
    expect(a.searchParams.get("state")).not.toBe(b.searchParams.get("state"));
    expect(a.searchParams.get("code_challenge")).not.toBe(b.searchParams.get("code_challenge"));
  });

  it("reuses a pending login so the first redirect can finish signing in", async () => {
    const fake = fakeSetupGithub();
    const first = await setupCall("/setup/api/login");
    const second = await setupCall("/setup/api/login", cookiesAfter(first));
    const original = new URL(first.headers.get("location")!);
    const repeated = new URL(second.headers.get("location")!);
    fake.codes.set("code-1", original.searchParams.get("code_challenge")!);

    const callbackPath = `/setup/api/callback?code=code-1&state=${original.searchParams.get("state")}`;
    const callback = await setupCall(callbackPath, cookiesAfter(first, second));
    expect(callback.status).toBe(303);
    expect(callback.headers.get("location")).toBe("/setup/");
    expect(cookieFrom(callback, "__Host-codehawk-session")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(repeated.searchParams.get("state") === original.searchParams.get("state")).toBe(true);
    expect(repeated.searchParams.get("code_challenge") === original.searchParams.get("code_challenge")).toBe(true);
    expect((await setupCall(callbackPath, cookiesAfter(first, second))).headers.get("location")).toBe("/setup/?error=login_expired");
  });

  it("each of two concurrent logins without cookies can finish after both responses arrive", async () => {
    const fake = fakeSetupGithub();
    const logins = await Promise.all([setupCall("/setup/api/login"), setupCall("/setup/api/login")]);
    const responses = [...logins];
    for (const [index, login] of logins.entries()) {
      const url = new URL(login.headers.get("location")!);
      const code = `code-${index + 1}`;
      fake.codes.set(code, url.searchParams.get("code_challenge")!);
      const callback = await setupCall(`/setup/api/callback?code=${code}&state=${url.searchParams.get("state")}`, cookiesAfter(...responses));
      expect(callback.status).toBe(303);
      expect(callback.headers.get("location")).toBe("/setup/");
      expect(cookieFrom(callback, "__Host-codehawk-session")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      responses.push(callback);
    }
  });

  it.each(["expired", "taken"])("replaces a %s login even if its cookie remains", async (condition) => {
    fakeSetupGithub();
    const first = await setupCall("/setup/api/login");
    const name = "login:" + await sha256Hex(cookieFrom(first, "__Host-codehawk-login")!);
    const stub = env.SETUP_SESSION.get(env.SETUP_SESSION.idFromName(name));
    const now = Math.floor(Date.now() / 1000);
    if (condition === "taken") await stub.takeLogin({ now });
    else await runInDurableObject(stub, async (_instance, state) => {
      const login = await state.storage.get<{ state: string; verifier: string; expires_at: number }>("login");
      await state.storage.put("login", { ...login!, expires_at: now });
    });

    const second = await setupCall("/setup/api/login", cookiesAfter(first));
    const original = new URL(first.headers.get("location")!);
    const replacement = new URL(second.headers.get("location")!);
    expect(replacement.searchParams.get("state") === original.searchParams.get("state")).toBe(false);
    expect(replacement.searchParams.get("code_challenge") === original.searchParams.get("code_challenge")).toBe(false);
  });

  it("refuses origins outside SETUP_ORIGINS and an unconfigured setup", async () => {
    fakeSetupGithub();
    expect((await setupCall("/setup/api/login", {}, {}, "https://codehawk-token.example")).status).toBe(404);
    const res = await setupCall("/setup/api/login", {}, { CODEHAWK_APP_CLIENT_SECRET: "" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "setup_not_configured", message: "The setup page is not configured yet." });
    expect((await setupCall("/setup/api/login", {}, { CODEHAWK_SESSION_KEY: "c2hvcnQ=" })).status).toBe(503);
  });

  it("the callback exchanges the code with the verifier and starts a Strict session at a fixed address", async () => {
    const fake = fakeSetupGithub();
    const { session, csrf, callback } = await signIn(fake);
    expect(callback.status).toBe(303);
    expect(callback.headers.get("location")).toBe("/setup/");
    expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(attributes(callback, "__Host-codehawk-session")).toEqual(expect.arrayContaining(["Path=/", "Secure", "HttpOnly", "SameSite=Strict", "Max-Age=3600"]));
    expect(attributes(callback, "__Host-codehawk-login")).toContain("Max-Age=0");
    expect(csrf).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fake.exchangeBodies[0]).toMatchObject({ client_id: CLIENT_ID, code: "code-1", redirect_uri: `${ORIGIN}/setup/api/callback` });
    expect(String(fake.exchangeBodies[0]!.code_verifier)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("a wrong state, a missing cookie or a reused login fail without a session", async () => {
    const fake = fakeSetupGithub();
    const logs = captureLogs();
    const login = await setupCall("/setup/api/login");
    const cookie = cookieFrom(login, "__Host-codehawk-login")!;
    const url = new URL(login.headers.get("location")!);
    fake.codes.set("code-1", url.searchParams.get("code_challenge")!);
    const wrong = await setupCall("/setup/api/callback?code=code-1&state=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&next=https://evil.example", { headers: { cookie: `__Host-codehawk-login=${cookie}` } });
    expect(wrong.status).toBe(303);
    expect(wrong.headers.get("location")).toBe("/setup/?error=login_failed");
    expect(cookieFrom(wrong, "__Host-codehawk-session")).toBeUndefined();
    expect(logs.lines.at(-1)?.args).toEqual([{ msg: "setup", route: "callback", outcome: "state_mismatch" }]);
    const reused = await setupCall(`/setup/api/callback?code=code-1&state=${url.searchParams.get("state")}`, { headers: { cookie: `__Host-codehawk-login=${cookie}` } });
    expect(reused.headers.get("location")).toBe("/setup/?error=login_expired");
    const none = await setupCall(`/setup/api/callback?code=code-1&state=${url.searchParams.get("state")}`);
    expect(none.headers.get("location")).toBe("/setup/?error=login_expired");
    expect(fake.exchangeBodies).toHaveLength(0);
  });

  it("a cancelled sign-in and a failed exchange are reported with fixed codes", async () => {
    fakeSetupGithub({ exchange: () => new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 }) });
    const login = await setupCall("/setup/api/login");
    const cookie = cookieFrom(login, "__Host-codehawk-login")!;
    const state = new URL(login.headers.get("location")!).searchParams.get("state");
    const denied = await setupCall(`/setup/api/callback?error=access_denied&state=${state}`, { headers: { cookie: `__Host-codehawk-login=${cookie}` } });
    expect(denied.headers.get("location")).toBe("/setup/?error=access_denied");
    const login2 = await setupCall("/setup/api/login");
    const failed = await setupCall(`/setup/api/callback?code=x&state=${new URL(login2.headers.get("location")!).searchParams.get("state")}`, { headers: { cookie: `__Host-codehawk-login=${cookieFrom(login2, "__Host-codehawk-login")}` } });
    expect(failed.headers.get("location")).toBe("/setup/?error=login_failed");
    expect(cookieFrom(failed, "__Host-codehawk-session")).toBeUndefined();
  });

  it.each([
    ["exchange_status", { exchange: () => new Response(null, { status: 503 }) }],
    ["exchange_error", { exchange: () => Response.json({ error: "bad_verification_code" }) }],
    ["user_lookup", { respond: (r) => r.url === `${API}/user` ? new Response(null, { status: 503 }) : undefined }],
  ] satisfies [string, Parameters<typeof fakeSetupGithub>[0]][])("logs %s and redirects with login_failed", async (outcome, options) => {
    const fake = fakeSetupGithub(options);
    const logs = captureLogs();
    const login = await setupCall("/setup/api/login");
    const url = new URL(login.headers.get("location")!);
    fake.codes.set("code-1", url.searchParams.get("code_challenge")!);
    const callback = await setupCall(`/setup/api/callback?code=code-1&state=${url.searchParams.get("state")}`, cookiesAfter(login));

    expect(callback.status).toBe(303);
    expect(callback.headers.get("location")).toBe("/setup/?error=login_failed");
    expect(cookieFrom(callback, "__Host-codehawk-session")).toBeUndefined();
    expect(fake.revokedUserTokens.length).toBe(fake.userTokens.length);
    expect(logs.lines.at(-1)?.args).toEqual([{ msg: "setup", route: "callback", outcome }]);
  });

  it("session returns the login and CSRF token only, and never the token", async () => {
    const { session, token } = await sessionFixture();
    const res = await setupCall("/setup/api/session", { headers: { cookie: `__Host-codehawk-session=${session}` } });
    const text = await res.text();
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(["csrf", "login"]);
    expect(text).not.toContain(token);
    expect(text).not.toContain("ghr_");
    const out = await setupCall("/setup/api/session", { headers: { cookie: "__Host-codehawk-session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    expect(out.status).toBe(401);
    expect(await out.json()).toEqual({ error: "signed_out", message: "Your session has ended. Sign in again." });
  });

  it("logout revokes the user token, deletes the session and clears the cookie", async () => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/logout", session, csrf, {});
    expect(res.status).toBe(204);
    expect(fake.revokedUserTokens).toEqual(fake.userTokens);
    expect(attributes(res, "__Host-codehawk-session")).toContain("Max-Age=0");
    expect((await setupCall("/setup/api/session", { headers: { cookie: `__Host-codehawk-session=${session}` } })).status).toBe(401);
  });

  it("a second sign-in on the same browser replaces and revokes the old session", async () => {
    const fake = fakeSetupGithub();
    const first = await signIn(fake);
    const login = await setupCall("/setup/api/login");
    const url = new URL(login.headers.get("location")!);
    fake.codes.set("code-2", url.searchParams.get("code_challenge")!);
    const callback = await setupCall(`/setup/api/callback?code=code-2&state=${url.searchParams.get("state")}`, {
      headers: { cookie: `__Host-codehawk-login=${cookieFrom(login, "__Host-codehawk-login")}; __Host-codehawk-session=${first.session}` },
    });
    const second = cookieFrom(callback, "__Host-codehawk-session");
    expect(second).toBeDefined();
    expect(second).not.toBe(first.session);
    expect(fake.revokedUserTokens).toEqual([fake.userTokens[0]]);
    expect((await setupCall("/setup/api/session", { headers: { cookie: `__Host-codehawk-session=${first.session}` } })).status).toBe(401);
  });
});

describe("setup API headers and CORS", () => {
  it("sends no CORS headers and the fixed security headers", async () => {
    fakeSetupGithub();
    const res = await setupCall("/setup/api/catalog", { headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
    const preflight = await setupCall("/setup/api/settings", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(preflight.status).toBe(405);
    expect([...preflight.headers.keys()].some((k) => k.startsWith("access-control-"))).toBe(false);
  });

  it("serves the static catalog without a session", async () => {
    fakeSetupGithub();
    const body = await (await setupCall("/setup/api/catalog")).json<Record<string, unknown>>();
    expect(body.providers).toEqual(["openai", "anthropic", "google", "cloudflare"]);
    expect((body.models as Record<string, string[]>).openai).toContain("gpt-5.6-sol");
    expect(body.upstreams).toEqual(["openai", "anthropic", "google"]);
  });

  it("the public token Worker does not serve setup routes", async () => {
    fakeSetupGithub();
    expect((await call("/setup/api/login")).status).toBe(404);
    expect((await call("/setup/api/catalog")).status).toBe(404);
  });

  it("applies the setup IP limiter", async () => {
    fakeSetupGithub();
    const res = await setupCall("/setup/api/catalog", {}, { SETUP_IP_LIMITER: { limit: async () => ({ success: false }) } } as never);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });
});

describe("repositories and settings", () => {
  it("checks write access with the signed-in user token", async () => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
    expect(res.status).toBe(200);
    const checks = fake.calls.filter((c) => c.method === "GET" && c.url.endsWith(`/repos/${REPO}`));
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => c.auth === `Bearer ${fake.userTokens[0]}` && c.auth.startsWith("Bearer ghu_"))).toBe(true);
  });

  it("lists only repositories the user can write to, sorted", async () => {
    const fake = fakeSetupGithub({ repositories: [
      { full_name: "octo-org/zeta", push: true }, { full_name: "octo-org/read-only", push: false },
      { full_name: "octo-org/archived", push: true, archived: true }, { full_name: "Octo-org/alpha", push: true },
    ] });
    const { session } = await signIn(fake);
    const res = await setupCall("/setup/api/repositories", { headers: { cookie: `__Host-codehawk-session=${session}` } });
    expect(await res.json()).toEqual({ repositories: [
      { full_name: "Octo-org/alpha", installation_id: 9001 }, { full_name: "octo-org/zeta", installation_id: 9001 },
    ], truncated: false });
  });

  it("reads the current file into the form with a read-only installation token that is revoked", async () => {
    const fake = fakeSetupGithub({ file: JSON.stringify({ project: "W", provider: "anthropic", model: "claude-opus-5" }) });
    const { session } = await signIn(fake);
    const res = await setupCall(`/setup/api/settings?repository=${REPO}`, { headers: { cookie: `__Host-codehawk-session=${session}` } });
    expect(await res.json()).toEqual({
      repository: REPO, source: "default_branch", pull_url: null, editable: true, reason: null,
      form: { provider: "anthropic", model: "claude-opus-5", jobs: {}, caps: {} }, locked_roles: [],
    });
    expect(fake.installationTokens.map((t) => t.body)).toEqual([{ repository_ids: [424242], permissions: { contents: "read", pull_requests: "read" } }]);
    expect(fake.revokedInstallationTokens).toEqual(fake.installationTokens.map((t) => t.token));
  });

  it("an invalid file is shown as not editable", async () => {
    const fake = fakeSetupGithub({ file: "{ not json" });
    const { session } = await signIn(fake);
    const body = await (await setupCall(`/setup/api/settings?repository=${REPO}`, { headers: { cookie: `__Host-codehawk-session=${session}` } })).json<Record<string, unknown>>();
    expect(body).toMatchObject({ editable: false, reason: "invalid_file", form: null });
  });
});

describe("saving settings", () => {
  it("opens a pull request that changes just the review cap for a custom provider", async () => {
    const file = {
      provider: "openai-compatible", model: "vendor/reviewer", base_url: "https://models.example.com/v1",
      credential: 2, price: { input: 1, output: 2 },
      jobs: { weekly_confirm: { model: "vendor/confirmer" }, pr_reply: { provider: "google", model: "gemini-3.7-flash" } },
      caps: { pr_review: 2, pr_reply: 0.1 },
    };
    const fake = fakeSetupGithub({ file: JSON.stringify(file, null, 2) + "\n" });
    const { session, csrf } = await signIn(fake);
    const settings = await setupCall(`/setup/api/settings?repository=${REPO}`, { headers: { cookie: `__Host-codehawk-session=${session}` } });
    expect(settings.status).toBe(200);
    const { connection, form } = await settings.json<{ connection: string; form: Record<string, unknown> }>();
    expect(connection).toBe("custom");
    expect(form).toEqual({ provider: file.provider, model: file.model, jobs: {}, caps: file.caps });
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: { connection, jobs: {}, caps: { ...file.caps, pr_review: 2.5 } } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pull_url: `https://github.com/${REPO}/pull/12`, pull_number: 12, created: true, changed: true });
    expect(fake.trees[0]!.tree).toEqual([expect.objectContaining({
      path: ".github/codehawk.json", content: JSON.stringify({ ...file, caps: { ...file.caps, pr_review: 2.5 } }, null, 2) + "\n",
    })]);
  });

  it("opens a setup pull request with an installation token scoped to the one repository", async () => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pull_url: `https://github.com/${REPO}/pull/12`, pull_number: 12, created: true, changed: true });
    const write = fake.installationTokens.filter((t) => t.body.permissions?.contents === "write");
    expect(write.map((t) => t.body)).toEqual([{ repository_ids: [424242], permissions: { contents: "write", pull_requests: "write" } }]);
    expect(fake.revokedInstallationTokens.sort()).toEqual(fake.installationTokens.map((t) => t.token).sort());
    expect(fake.trees[0]!.tree).toEqual([expect.objectContaining({ path: ".github/codehawk.json", content: `${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" } }, caps: { pr_review: 1 } }, null, 2)}\n` })]);
    expect(fake.refsCreated[0]).toEqual({ ref: "refs/heads/codehawk/setup", sha: "newcommit" });
    expect(fake.pullsCreated[0]).toMatchObject({ title: "Set up Code Hawk", head: "codehawk/setup", base: "main", maintainer_can_modify: false });
    const userWrites = fake.calls.filter((c) => c.method !== "GET" && c.auth && fake.userTokens.some((t) => c.auth === `Bearer ${t}`));
    expect(userWrites).toEqual([]);
  });

  it("adds to the open setup pull request without force", async () => {
    const fake = fakeSetupGithub({ openPull: { number: 7, head: "headsha" }, file: JSON.stringify({ provider: "openai", model: "gpt-5.6-luna" }) });
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
    expect(await res.json()).toEqual({ pull_url: `https://github.com/${REPO}/pull/7`, pull_number: 7, created: false, changed: true });
    expect(fake.commits[0]!.parents).toEqual(["headsha"]);
    expect(fake.refsPatched).toEqual([{ sha: "newcommit", force: false }]);
    expect(fake.pullsCreated).toEqual([]);
  });

  it("refuses when the user lost write access since signing in", async () => {
    const fake = fakeSetupGithub({ push: false });
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "write_access_required", message: "You need write access to this repository to change its settings." });
    expect(fake.installationTokens).toEqual([]);
  });

  it("maps a GitHub 403 on the repository to organization_blocked", async () => {
    const fake = fakeSetupGithub({ repoStatus: 403 });
    const { session, csrf } = await signIn(fake);
    expect(await (await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM })).json()).toMatchObject({ error: "organization_blocked" });
  });

  it("refuses cross-site requests and a missing or wrong CSRF token", async () => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const body = { repository: REPO, form: FORM };
    expect(await (await post("/setup/api/settings", session, csrf, body, { origin: "https://evil.example" })).json()).toMatchObject({ error: "forbidden_origin" });
    expect(await (await post("/setup/api/settings", session, csrf, body, { "sec-fetch-site": "cross-site" })).json()).toMatchObject({ error: "forbidden_origin" });
    expect(await (await post("/setup/api/settings", session, "wrong", body)).json()).toMatchObject({ error: "csrf_failed" });
    expect(await (await post("/setup/api/settings", session, csrf, body, { "content-type": "text/plain" })).json()).toMatchObject({ error: "invalid_request" });
    expect(fake.installationTokens).toEqual([]);
  });

  it("returns form errors with their field and writes nothing", async () => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: { ...FORM, model: "claude-opus-5" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "unknown_model", message: "Pick a model from the list.", field: "model" });
    expect(fake.installationTokens.filter((t) => t.body.permissions?.contents === "write")).toEqual([]);
  });

  it("refuses a setup branch that exists without an open pull request", async () => {
    const fake = fakeSetupGithub({ branchExists: true });
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "setup_branch_exists" });
    expect(fake.refsPatched).toEqual([]);
  });

  it("limits saves per session", async () => {
    const fake = fakeSetupGithub({ openPull: { number: 7, head: "headsha" } });
    const { session, csrf } = await signIn(fake);
    for (let i = 0; i < 10; i++) expect((await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM })).status).toBe(200);
    expect((await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM })).status).toBe(429);
  });

  it("logs one line per request without names or tokens", async () => {
    const fake = fakeSetupGithub();
    const logs = captureLogs();
    const { session, csrf } = await signIn(fake);
    await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
    const text = logs.text().join("\n");
    expect(text).toContain('"msg":"setup"');
    for (const secret of [REPO, "widgets", "octocat", session, csrf, ...fake.userTokens, ...fake.installationTokens.map((t) => t.token), "code-1"]) {
      expect(text).not.toContain(secret);
    }
  });
});


describe("setup security corrections", () => {
  async function storedSession(session: string) {
    const name = "session:" + await sha256Hex(session);
    return { name, stub: env.SETUP_SESSION.get(env.SETUP_SESSION.idFromName(name)) };
  }

  it("stores ciphertext that decrypts with the session key and never stores a refresh token", async () => {
    const fake = fakeSetupGithub();
    const { session } = await signIn(fake);
    const { name, stub } = await storedSession(session);
    const record = await stub.read({ now: Math.floor(Date.now() / 1000) });
    expect(record).not.toBeNull();
    expect(record!.ciphertext).not.toBe(fake.userTokens[0]);
    expect(await decryptToken(record!, env.CODEHAWK_SESSION_KEY!, name)).toBe(fake.userTokens[0]);
    const all = await runInDurableObject(stub, async (_instance, state) => Object.fromEntries(await state.storage.list()));
    expect(JSON.stringify(all)).not.toMatch(/refresh|ghr_|ghu_/);
  });

  it.each([1201, 3600])("expires after %s seconds and the alarm revokes the stored user token", async (elapsed) => {
    const fake = fakeSetupGithub();
    const { session } = await signIn(fake);
    const { stub } = await storedSession(session);
    const now = Math.floor(Date.now() / 1000);
    if (elapsed === 3600) {
      for (const offset of [1000, 2000, 3000]) expect(await stub.read({ now: now + offset })).not.toBeNull();
    }
    expect(await stub.read({ now: now + elapsed })).toBeNull();
    await runDurableObjectAlarm(stub);
    expect(fake.revokedUserTokens).toEqual(fake.userTokens);
    expect(fake.calls.some((c) => c.method === "DELETE" && c.url.endsWith(`/applications/${CLIENT_ID}/token`))).toBe(true);
  });

  it("refuses logout without Origin, with cross-site metadata or without CSRF", async () => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const headers = { cookie: `__Host-codehawk-session=${session}`, origin: ORIGIN, "content-type": "application/json", "x-codehawk-csrf": csrf };
    for (const missing of ["origin", "x-codehawk-csrf"]) {
      const h = new Headers(headers);
      h.delete(missing);
      expect((await setupCall("/setup/api/logout", { method: "POST", headers: h, body: "{}" })).status).toBe(403);
    }
    expect((await post("/setup/api/logout", session, csrf, {}, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(fake.revokedUserTokens).toEqual([]);
  });

  it("refuses bodies over 16 KiB", async () => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    expect((await post("/setup/api/settings", session, csrf, { padding: "x".repeat(16 * 1024) })).status).toBe(413);
    expect(fake.installationTokens).toEqual([]);
  });

  it("never requests workflows permission and revokes tokens after a failed save", async () => {
    const fake = fakeSetupGithub({ respond: (r) => r.url.endsWith("/git/trees") ? Response.json({}, { status: 500 }) : undefined });
    const { session, csrf } = await signIn(fake);
    expect((await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM })).status).toBe(502);
    expect(fake.installationTokens.every((t) => !Object.hasOwn(t.body.permissions!, "workflows"))).toBe(true);
    expect(fake.revokedInstallationTokens.sort()).toEqual(fake.installationTokens.map((t) => t.token).sort());
  });

  it("ends a hanging GitHub call at ten seconds with github_error", async () => {
    const { session, csrf } = await sessionFixture();
    let start!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => { start = resolve; });
    fakeSetupGithub({ respond: (req) => {
      if (!req.url.endsWith(`/repos/${REPO}`)) return;
      return new Promise<Response>((_resolve, reject) => {
        req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
        start(req.signal);
      });
    } });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    // workerd's native AbortSignal.timeout does not use the fake setTimeout.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    try {
      const response = post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
      const signal = await Promise.race([
        started,
        response.then(() => { throw new Error("The save finished before the hanging GitHub request"); }),
      ]);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      const res = await response;
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ error: "github_error" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([403, 429])("maps writer refusal %s to the page github_error", async (status) => {
    const fake = fakeSetupGithub({ respond: (r) => r.method === "POST" && r.url.endsWith("/git/refs") ? Response.json({}, { status }) : undefined });
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "github_error", message: "GitHub did not respond as expected. Try again shortly." });
  });

  it.each(["README.md", ".github/workflows/codehawk.yml"])("refuses a client supplied path %s before any GitHub call", async (path) => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const start = fake.calls.length;
    expect((await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM, files: [{ path, content: "x" }] })).status).toBe(400);
    expect(fake.calls).toHaveLength(start);
  });
});

describe("setup token admission", () => {
  const routes = ["repositories", "read", "save"] as const;
  async function request(route: typeof routes[number], session: string, csrf: string, bindings: Partial<Env>) {
    const headers = { cookie: `__Host-codehawk-session=${session}`, origin: ORIGIN, "content-type": "application/json", "x-codehawk-csrf": csrf };
    return route === "save"
      ? setupCall("/setup/api/settings", { method: "POST", headers, body: JSON.stringify({ repository: REPO, form: FORM }) }, bindings)
      : setupCall(route === "read" ? `/setup/api/settings?repository=${REPO}` : "/setup/api/repositories", { headers }, bindings);
  }

  it.each(routes)("refuses %s while paused before any GitHub request", async (route) => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const start = fake.calls.length;
    const res = await request(route, session, csrf, { CODEHAWK_DISABLED: "1" });
    expect(res.status).toBe(ERRORS.service_paused[0]);
    expect(await res.json()).toEqual({ error: "service_paused", message: ERRORS.service_paused[1] });
    expect(fake.calls).toHaveLength(start);
    expect(fake.installationTokens).toEqual([]);
  });

  it.each(routes)("refuses a denied installation on %s without minting", async (route) => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const res = await request(route, session, csrf, { CODEHAWK_DENIED_INSTALLATIONS: [9001] });
    if (route === "repositories") {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ repositories: [], truncated: false });
    } else {
      expect(res.status).toBe(ERRORS.installation_denied[0]);
      expect(await res.json()).toEqual({ error: "installation_denied", message: ERRORS.installation_denied[1] });
    }
    expect(fake.installationTokens).toEqual([]);
  });

  it.each(routes)("fails closed on %s when the deny list is malformed", async (route) => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    for (const value of [undefined, "[]", [0], ["9001"], {}]) {
      const start = fake.calls.length;
      const res = await request(route, session, csrf, { CODEHAWK_DENIED_INSTALLATIONS: value } as Partial<Env>);
      expect(res.status).toBe(ERRORS.not_configured[0]);
      expect(await res.json()).toEqual({ error: "not_configured", message: ERRORS.not_configured[1] });
      expect(fake.calls).toHaveLength(start);
    }
    expect(fake.installationTokens).toEqual([]);
  });
});


describe("settings save base races", () => {
  it.each([false, true])("refuses a stale read without writes, open pull %s", async (open) => {
    let reads = 0;
    const fake = fakeSetupGithub({
      ...(open ? { openPull: { number: 7, head: "headsha" } } : {}),
      respond: (r) => {
        if (!open && r.url.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: ++reads === 1 ? "mainsha" : "movedsha" } });
        if (open && r.url.includes("/pulls?")) return Response.json([{ number: 7, html_url: `https://github.com/${REPO}/pull/7`, head: { sha: ++reads === 1 ? "headsha" : "movedsha", repo: { full_name: REPO } }, base: { ref: "main" } }]);
      },
    });
    const { session, csrf } = await signIn(fake);
    const res = await post("/setup/api/settings", session, csrf, { repository: REPO, form: FORM });
    expect(await res.json()).toMatchObject({ error: "setup_branch_moved" });
    expect(fake.trees).toEqual([]);
    expect(fake.commits).toEqual([]);
    expect(fake.refsCreated).toEqual([]);
    expect(fake.refsPatched).toEqual([]);
    expect(fake.calls.some((c) => c.url.includes(`?ref=${open ? "headsha" : "mainsha"}`))).toBe(true);
  });
});
