import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import { setupApp } from "../src/setup/app";
import { allowAllLimiter, API } from "./helpers";

export const ORIGIN = "https://codehawk-site.example";
export const CLIENT_ID = "Iv23li7SXnTdj2R2zXPY";
export const CLIENT_SECRET = "test-client-secret";
export const REPO = "octo-org/widgets";
export const INSTALLATION = 9001;

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}
function b64url(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export async function challengeOf(verifier: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export type SetupFakeOptions = {
  push?: boolean;
  /** Status for GET /repos/{o}/{r} with the user token. */
  repoStatus?: number;
  file?: string | null;
  respond?: (request: Request) => Response | Promise<Response> | undefined;
  openPull?: { number: number; head: string; base?: string; headRepo?: string } | null;
  branchExists?: boolean;
  userInstallations?: number[];
  repositories?: { full_name: string; push: boolean; archived?: boolean }[];
  exchange?: () => Response;
};

export function fakeSetupGithub(opts: SetupFakeOptions = {}) {
  const state = {
    signals: [] as boolean[],
    refsDeleted: [] as string[],
    calls: [] as { method: string; url: string; auth: string | null; body: string | null }[],
    codes: new Map<string, string>(),
    userTokens: [] as string[],
    revokedUserTokens: [] as string[],
    installationTokens: [] as { token: string; body: { repository_ids?: number[]; permissions?: Record<string, string> } }[],
    revokedInstallationTokens: [] as string[],
    exchangeBodies: [] as Record<string, unknown>[],
    commits: [] as { tree: unknown; parents: string[]; message: string }[],
    trees: [] as { base_tree: string; tree: { path: string; content?: string; sha?: null; mode: string; type: string }[] }[],
    pullsCreated: [] as Record<string, unknown>[],
    refsCreated: [] as Record<string, unknown>[],
    refsPatched: [] as Record<string, unknown>[],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const copy = req.clone();
    const body = req.method === "GET" ? null : await req.text();
    const auth = req.headers.get("authorization");
    state.signals.push(init?.signal instanceof AbortSignal);
    state.calls.push({ method: req.method, url: req.url, auth, body });
    const override = opts.respond?.(copy);
    if (override) return override;
    if (req.url === "https://github.com/login/oauth/access_token" && req.method === "POST") {
      if (opts.exchange) return opts.exchange();
      const form = JSON.parse(body ?? "{}");
      state.exchangeBodies.push(form);
      const challenge = state.codes.get(form.code);
      if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET || !challenge) return json(200, { error: "bad_verification_code" });
      if (form.redirect_uri !== `${ORIGIN}/setup/api/callback`) return json(200, { error: "redirect_uri_mismatch" });
      if ((await challengeOf(String(form.code_verifier))) !== challenge) return json(200, { error: "bad_verification_code" });
      state.codes.delete(form.code);
      const token = `ghu_${crypto.randomUUID().replace(/-/g, "")}`;
      state.userTokens.push(token);
      return json(200, { access_token: token, expires_in: 28800, refresh_token: "ghr_refresh_never_stored", refresh_token_expires_in: 15897600, token_type: "bearer", scope: "" });
    }
    if (!req.url.startsWith(`${API}/`)) return json(404, { message: "Not Found" });
    const path = req.url.slice(API.length);
    const bearer = auth?.replace(/^Bearer /, "") ?? "";
    const userOk = state.userTokens.includes(bearer) && !state.revokedUserTokens.includes(bearer);
    const inst = state.installationTokens.find((t) => t.token === bearer && !state.revokedInstallationTokens.includes(bearer));
    if (path === `/applications/${CLIENT_ID}/token` && req.method === "DELETE") {
      if (auth !== `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`) return json(401, {});
      state.revokedUserTokens.push(JSON.parse(body ?? "{}").access_token);
      return new Response(null, { status: 204 });
    }
    if (path === "/user" && req.method === "GET") return userOk ? json(200, { login: "octocat", id: 1 }) : json(401, {});
    if (path.startsWith("/user/installations?") && req.method === "GET") {
      if (!userOk) return json(401, {});
      const ids = opts.userInstallations ?? [INSTALLATION];
      return json(200, { total_count: ids.length, installations: ids.map((id) => ({ id, account: { login: "octo-org" } })) });
    }
    const userRepos = path.match(/^\/user\/installations\/(\d+)\/repositories\?/);
    if (userRepos && req.method === "GET") {
      if (!userOk) return json(401, {});
      const list = opts.repositories ?? [{ full_name: REPO, push: true }];
      return json(200, { total_count: list.length, repositories: list.map((r, i) => ({ id: 100 + i, full_name: r.full_name, archived: r.archived ?? false, permissions: { admin: false, push: r.push, pull: true } })) });
    }
    if (path === `/repos/${REPO}` && req.method === "GET") {
      if (!userOk && !inst) return json(401, {});
      if (opts.repoStatus && opts.repoStatus !== 200) return json(opts.repoStatus, {});
      return json(200, { id: 424242, full_name: REPO, default_branch: "main", archived: false, private: true, permissions: { admin: false, push: userOk && (opts.push ?? true), pull: true } });
    }
    if (path === `/repos/${REPO}/installation` && req.method === "GET") return json(200, { id: INSTALLATION, suspended_at: null });
    if (path === `/app/installations/${INSTALLATION}/access_tokens` && req.method === "POST") {
      const token = `ghs_${crypto.randomUUID().replace(/-/g, "")}`;
      state.installationTokens.push({ token, body: JSON.parse(body ?? "{}") });
      return json(201, { token, expires_at: "2026-11-23T10:00:00Z" });
    }
    if (path === "/installation/token" && req.method === "DELETE") {
      state.revokedInstallationTokens.push(bearer);
      return new Response(null, { status: 204 });
    }
    if (!inst) return json(401, { message: "Bad credentials" });
    const write = inst.body.permissions?.contents === "write";
    if (path.startsWith(`/repos/${REPO}/pulls?`) && req.method === "GET") {
      const pull = opts.openPull;
      return json(200, pull ? [{ number: pull.number, html_url: `https://github.com/${REPO}/pull/${pull.number}`, head: { ref: "codehawk/setup", sha: pull.head, repo: { full_name: pull.headRepo ?? REPO } }, base: { ref: pull.base ?? "main" } }] : []);
    }
    const contents = path.match(/^\/repos\/octo-org\/widgets\/contents\/\.github\/codehawk\.json\?ref=(.+)$/);
    if (contents && req.method === "GET") {
      const text = opts.file;
      if (text === null || text === undefined) return json(404, {});
      const bytes = new TextEncoder().encode(text);
      return json(200, { type: "file", encoding: "base64", size: bytes.length, content: btoa(String.fromCharCode(...bytes)), sha: "filesha" });
    }
    if (path === `/repos/${REPO}/git/ref/heads/main`) return json(200, { object: { sha: "mainsha" } });
    if (path === `/repos/${REPO}/git/ref/heads/codehawk/setup`) return opts.branchExists || opts.openPull ? json(200, { object: { sha: opts.openPull?.head ?? "e".repeat(40) } }) : json(404, {});
    // A leftover branch in these fixtures carries commits of its own, so it is still refused.
    if (path === `/repos/${REPO}/compare/main...${"e".repeat(40)}`) return json(200, { ahead_by: 1, status: "diverged" });
    const commit = path.match(/^\/repos\/octo-org\/widgets\/git\/commits\/(\w+)$/);
    if (commit && req.method === "GET") return json(200, { sha: commit[1], tree: { sha: `tree-${commit[1]}` } });
    if (!write) return json(403, { message: "Resource not accessible by integration" });
    if (path === `/repos/${REPO}/git/trees` && req.method === "POST") { state.trees.push(JSON.parse(body!)); return json(201, { sha: "newtree" }); }
    if (path === `/repos/${REPO}/git/commits` && req.method === "POST") { state.commits.push(JSON.parse(body!)); return json(201, { sha: "newcommit" }); }
    if (path === `/repos/${REPO}/git/refs` && req.method === "POST") { state.refsCreated.push(JSON.parse(body!)); return json(201, {}); }
    if (path === `/repos/${REPO}/git/refs/heads/codehawk/setup` && req.method === "DELETE") { state.refsDeleted.push(path); return new Response(null, { status: 204 }); }
    if (path === `/repos/${REPO}/git/refs/heads/codehawk/setup` && req.method === "PATCH") { state.refsPatched.push(JSON.parse(body!)); return json(200, {}); }
    if (path === `/repos/${REPO}/pulls` && req.method === "POST") { state.pullsCreated.push(JSON.parse(body!)); return json(201, { number: 12, html_url: `https://github.com/${REPO}/pull/12` }); }
    return json(404, { message: "Not Found" });
  });
  return state;
}

export async function setupCall(path: string, init: RequestInit = {}, bindings: Partial<Env> = {}, origin = ORIGIN) {
  const ctx = createExecutionContext();
  const res = await setupApp.fetch(new Request(`${origin}${path}`, init), { ...env, SETUP_IP_LIMITER: allowAllLimiter, ...bindings } as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export function cookieFrom(res: Response, name: string): string | undefined {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const [key, value] = pair!.split("=");
    if (key === name) return value;
  }
  return undefined;
}

/** Runs login and callback against the fake and returns the session cookie and CSRF token. */
export async function signIn(fake: ReturnType<typeof fakeSetupGithub>) {
  const login = await setupCall("/setup/api/login");
  const location = new URL(login.headers.get("location")!);
  const loginCookie = cookieFrom(login, "__Host-codehawk-login")!;
  fake.codes.set("code-1", location.searchParams.get("code_challenge")!);
  const callback = await setupCall(`/setup/api/callback?code=code-1&state=${location.searchParams.get("state")}`, { headers: { cookie: `__Host-codehawk-login=${loginCookie}` } });
  const session = cookieFrom(callback, "__Host-codehawk-session")!;
  const info = await setupCall("/setup/api/session", { headers: { cookie: `__Host-codehawk-session=${session}` } });
  const { csrf } = await info.json<{ csrf: string }>();
  return { session, csrf, callback };
}

export function post(path: string, session: string, csrf: string, body: unknown, extra: Record<string, string> = {}) {
  return setupCall(path, {
    method: "POST",
    headers: { cookie: `__Host-codehawk-session=${session}`, origin: ORIGIN, "content-type": "application/json", "x-codehawk-csrf": csrf, "sec-fetch-site": "same-origin", ...extra },
    body: JSON.stringify(body),
  });
}
