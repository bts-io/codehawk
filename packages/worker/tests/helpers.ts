import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import worker from "../src/index";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_APP_PRIVATE_KEY_PKCS8: string;
      TEST_APP_PUBLIC_JWK: string;
      TEST_OIDC_PRIVATE_KEY: string;
      TEST_OIDC_PUBLIC_JWK: string;
      TEST_OIDC_ROGUE_PRIVATE_KEY: string;
    }
  }
}

export const BASE = "https://codehawk-token.example";
export const API = "https://api.github.com";
export const JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";
export const ISSUER = "https://token.actions.githubusercontent.com";
export const AUDIENCE = "codehawk";
export const REPO = "octo-org/widgets";
export const REPO_ID = 424242;
/** Each fakeGithub() call gets a fresh default installation id, so rate counts never carry over between tests. */
let nextInstallationId = 5001;
/** The union of every trusted workflow slice (contract 14). The default identity (fix-request publish) holds all of it. */
export const EXCHANGE_ALLOWLIST = {
  contents: ["read", "write"],
  pull_requests: ["read", "write"],
  issues: ["read", "write"],
} as const;

/** The release the test Worker trusts. vitest.config.ts binds CODEHAWK_RELEASES to { [RELEASE_TAG]: RELEASE_SHA }. */
export const RELEASE_TAG = "v1.0.0";
export const RELEASE_SHA = "0123456789abcdef0123456789abcdef01234567";
export function workflowRef(file: string, ref = `refs/tags/${RELEASE_TAG}`): string {
  return `bts-io/codehawk/.github/workflows/${file}@${ref}`;
}
/** Which trusted workflow a test token comes from when a test names only the event. */
const EVENT_WORKFLOW: Record<string, string> = {
  pull_request: "pr-review.yml",
  pull_request_review_comment: "pr-review.yml",
  issue_comment: "fix-request.yml",
  schedule: "weekly-review.yml",
  workflow_dispatch: "weekly-review.yml",
  issues: "fix-issues.yml",
};
/** A permissive stand-in for the TOKEN_IP_LIMITER rate limiting binding. Tests that check the limit pass their own. */
export const allowAllLimiter = { limit: async (_options: { key: string }) => ({ success: true }) };
export const REQUESTED_PERMISSIONS = { contents: "read", pull_requests: "write" };

const enc = new TextEncoder();
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

export function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function importSigningKey(base64: string) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", bytes, RSA, false, ["sign"]);
}

/** The fake GitHub OIDC signing key (published in the fake JWKS) and a rogue key that is not. */
const [oidcSigningKey, rogueSigningKey] = await Promise.all([
  importSigningKey(env.TEST_OIDC_PRIVATE_KEY),
  importSigningKey(env.TEST_OIDC_ROGUE_PRIVATE_KEY),
]);
export const rogueKey = { privateKey: rogueSigningKey };
export const KID = "test-kid-1";
export const publicJwk = { ...JSON.parse(env.TEST_OIDC_PUBLIC_JWK) as JsonWebKey, kid: KID, alg: "RS256", use: "sig" };

export const nowSeconds = () => Math.floor(Date.now() / 1000);

export function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = nowSeconds();
  const event = typeof overrides.event_name === "string" ? overrides.event_name : "issue_comment";
  return {
    jti: crypto.randomUUID(),
    sub: `repo:${REPO}:ref:refs/heads/main`,
    aud: AUDIENCE,
    ref: "refs/heads/main",
    ref_type: "branch",
    repository: REPO,
    repository_id: String(REPO_ID),
    repository_owner: "octo-org",
    repository_owner_id: "99",
    run_id: "777000111",
    run_number: "12",
    run_attempt: "1",
    actor: "octocat",
    workflow: "Code Hawk",
    event_name: "issue_comment",
    job_workflow_ref: workflowRef(EVENT_WORKFLOW[event] ?? "fix-request.yml"),
    job_workflow_sha: RELEASE_SHA,
    iss: ISSUER,
    iat: now,
    nbf: now,
    exp: now + 300,
    ...overrides,
  };
}

/** Mints a GitHub-shaped OIDC token. `drop` removes claims after overrides. */
export async function mintOidc(
  overrides: Record<string, unknown> = {},
  opts: { key?: CryptoKey; kid?: string; header?: Record<string, unknown>; drop?: string[] } = {},
): Promise<string> {
  const header = { typ: "JWT", alg: "RS256", kid: opts.kid ?? KID, x5t: "unused", ...opts.header };
  const body = claims(overrides);
  for (const k of opts.drop ?? []) delete body[k];
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(body))}`;
  const sig = new Uint8Array(await crypto.subtle.sign(RSA, opts.key ?? oidcSigningKey, enc.encode(input)));
  return `${input}.${b64url(sig)}`;
}

export type GithubFake = {
  /** The installation id the default install map uses for REPO. */
  installationId: number;
  calls: { method: string; url: string; auth: string | null; body: string | null }[];
  /** Per call: whether the caller passed an AbortSignal in the fetch init (contract 14 timeouts). */
  signals: boolean[];
  appJwts: string[];
  issuedTokens: string[];
  jwksFetches: () => number;
  revoked: () => number;
  /** Parsed create-token request bodies, by the token GitHub issued for them. */
  tokenBodies: Record<string, { repositories?: string[]; repository_ids?: number[]; permissions?: Record<string, string> }>;
  /** Tokens revoked through DELETE /installation/token, in order. */
  revokedTokens: string[];
};

export type GithubOptions = {
  /** repository full name -> installation id. Default: REPO -> a fresh id (GithubFake.installationId). */
  installed?: Record<string, number>;
  /** pull number -> head repo full name (null for a deleted head repo). */
  pulls?: Record<number, string | null>;
  /** Replaces the JWKS response, including fetch failures. */
  jwks?: () => Response;
  /** Replaces the installation lookup response. */
  installation?: () => Response;
  /** Replaces the create-token response. */
  createToken?: () => Response;
  /**
   * Lowercased repository full name -> the text of its .github/codehawk.json on the default branch, or a Response to
   * return instead. Missing names are a 404. A read needs an issued token whose create body named the repository in
   * `repositories` with contents read or write, as GitHub would require.
   */
  consent?: Record<string, string | (() => Response)>;
  /** Repository metadata served only to an unrevoked installation token covering the repository. */
  repositories?: Record<string, { private: boolean } | (() => Response)>;
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let appVerificationKey: Promise<CryptoKey> | undefined;
async function appJwtValid(jwt: string): Promise<boolean> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return false;
  const [h, p, s] = parts as [string, string, string];
  const header = JSON.parse(new TextDecoder().decode(fromB64url(h)));
  const payload = JSON.parse(new TextDecoder().decode(fromB64url(p)));
  if (header.alg !== "RS256" || header.typ !== "JWT") return false;
  const key = await (appVerificationKey ??= crypto.subtle.importKey("jwk", JSON.parse(env.TEST_APP_PUBLIC_JWK), RSA, false, ["verify"]));
  if (!(await crypto.subtle.verify(RSA, key, fromB64url(s), enc.encode(`${h}.${p}`)))) return false;
  const now = nowSeconds();
  return (
    payload.iss === "123456" &&
    payload.iat <= now - 50 &&
    payload.iat >= now - 70 &&
    payload.exp >= now + 530 &&
    payload.exp <= now + 550
  );
}

/** Fakes GitHub (JWKS, REST API). Anything else is a 404 and recorded, so a test can see unexpected calls. */
export function fakeGithub(opts: GithubOptions = {}): GithubFake {
  const installationId = nextInstallationId++;
  const installed = opts.installed ?? { [REPO]: installationId };
  const fake: GithubFake & { _jwks: number; _revoked: number } = {
    installationId,
    calls: [],
    signals: [],
    appJwts: [],
    issuedTokens: [],
    _jwks: 0,
    _revoked: 0,
    jwksFetches: () => fake._jwks,
    revoked: () => fake._revoked,
    tokenBodies: {},
    revokedTokens: [],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = req.url;
    const method = req.method;
    const auth = req.headers.get("authorization");
    const body = method === "GET" || method === "HEAD" ? null : await req.text();
    fake.calls.push({ method, url, auth, body });
    fake.signals.push(init?.signal instanceof AbortSignal);

    if (url === JWKS_URL && method === "GET") {
      fake._jwks++;
      return opts.jwks ? opts.jwks() : json(200, { keys: [publicJwk] });
    }
    if (!url.startsWith(`${API}/`)) return json(404, { message: "Not Found" });
    if (req.headers.get("x-github-api-version") !== "2022-11-28") return json(400, { message: "api version" });
    if (!req.headers.get("user-agent")) return json(403, { message: "user agent required" });

    const path = url.slice(API.length);
    const inst = path.match(/^\/repos\/([^/]+)\/([^/]+)\/installation$/);
    if (inst && method === "GET") {
      const jwt = auth?.replace(/^Bearer /, "") ?? "";
      fake.appJwts.push(jwt);
      if (!(await appJwtValid(jwt))) return json(401, { message: "Bad credentials" });
      if (opts.installation) return opts.installation();
      const id = installed[`${inst[1]}/${inst[2]}`];
      return id ? json(200, { id, account: { login: inst[1] }, suspended_at: null }) : json(404, { message: "Not Found" });
    }
    const create = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (create && method === "POST") {
      const jwt = auth?.replace(/^Bearer /, "") ?? "";
      fake.appJwts.push(jwt);
      if (!(await appJwtValid(jwt))) return json(401, { message: "Bad credentials" });
      if (opts.createToken) return opts.createToken();
      const token = `ghs_issued${crypto.randomUUID().replace(/-/g, "")}`;
      fake.issuedTokens.push(token);
      fake.tokenBodies[token] = JSON.parse(body ?? "{}");
      return json(201, {
        token,
        expires_at: "2026-11-23T10:00:00Z",
        permissions: JSON.parse(body ?? "{}").permissions,
        repository_selection: "selected",
      });
    }
    const pull = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
    if (pull && method === "GET") {
      const token = auth?.replace(/^Bearer /, "") ?? "";
      if (!fake.issuedTokens.includes(token)) return json(401, { message: "Bad credentials" });
      const n = Number(pull[3]);
      if (!opts.pulls || !(n in opts.pulls)) return json(404, { message: "Not Found" });
      const head = opts.pulls[n];
      return json(200, { number: n, head: { repo: head === null ? null : { full_name: head } } });
    }
    if (path === "/installation/token" && method === "DELETE") {
      const token = auth?.replace(/^Bearer /, "") ?? "";
      if (!fake.issuedTokens.includes(token)) return json(401, { message: "Bad credentials" });
      fake._revoked++;
      fake.revokedTokens.push(token);
      return new Response(null, { status: 204 });
    }
    const repository = path.match(/^\/repos\/([^/]+)\/([^/?]+)$/);
    if (repository && method === "GET") {
      const token = auth?.replace(/^Bearer /, "") ?? "";
      const grant = fake.tokenBodies[token];
      if (!fake.issuedTokens.includes(token) || fake.revokedTokens.includes(token) || !grant) return json(401, { message: "Bad credentials" });
      const name = repository[2]!.toLowerCase();
      if (!(grant.repositories ?? []).some((r) => r.toLowerCase() === name)) return json(404, { message: "Not Found" });
      const data = opts.repositories?.[`${repository[1]}/${repository[2]}`.toLowerCase()] ?? { private: false };
      return typeof data === "function" ? data() : json(200, data);
    }
    const contents = path.match(/^\/repos\/([^/]+)\/([^/?]+)\/contents\/\.github\/codehawk\.json$/);
    if (contents && method === "GET") {
      const token = auth?.replace(/^Bearer /, "") ?? "";
      const grant = fake.tokenBodies[token];
      if (!fake.issuedTokens.includes(token) || fake.revokedTokens.includes(token) || !grant) return json(401, { message: "Bad credentials" });
      const name = contents[2]!.toLowerCase();
      const covered = (grant.repositories ?? []).some((r) => r.toLowerCase() === name);
      if (!covered || !["read", "write"].includes(grant.permissions?.contents ?? "")) return json(404, { message: "Not Found" });
      const file = opts.consent?.[`${contents[1]}/${contents[2]}`.toLowerCase()];
      if (file === undefined) return json(404, { message: "Not Found" });
      if (typeof file === "function") return file();
      const bytes = enc.encode(file);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      const b64 = btoa(bin).replace(/(.{60})/g, "$1\n");
      return json(200, { type: "file", encoding: "base64", size: bytes.length, name: "codehawk.json", path: ".github/codehawk.json", content: b64 });
    }
    return json(404, { message: "Not Found" });
  });
  return fake;
}

/** Every console call, as one string each (args JSON-encoded). */
export function captureLogs() {
  const lines: { level: string; args: unknown[] }[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push({ level, args });
    });
  }
  return {
    lines,
    text: () => lines.map((l) => l.args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")),
  };
}

export async function call(path: string, init: RequestInit = {}, bindings: Partial<Env> = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${BASE}${path}`, init) as never, { ...env, TOKEN_IP_LIMITER: allowAllLimiter, ...bindings } as never, ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

export async function exchange(
  jwt: string | undefined,
  body: unknown = { repository: REPO, permissions: REQUESTED_PERMISSIONS },
  bindings: Partial<Env> = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (jwt !== undefined) headers.authorization = `Bearer ${jwt}`;
  return call(
    "/v1/token",
    { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) },
    bindings,
  );
}

export async function sign(secret: string, body: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, typeof body === "string" ? enc.encode(body) : body));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Base64 runs of the App private key PEM: no output may contain any of them. */
export function privateKeyChunks(): string[] {
  const chunks: string[] = [];
  for (const pem of [env.CODEHAWK_APP_PRIVATE_KEY ?? "", env.TEST_APP_PRIVATE_KEY_PKCS8]) {
    const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    for (let i = 0; i + 24 <= b64.length; i += 24) chunks.push(b64.slice(i, i + 24));
  }
  return chunks;
}
