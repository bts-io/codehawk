export const DEFAULT_WORKER_URL = "https://token.codehawk.app";
export const OIDC_AUDIENCE = "codehawk";
export const HOSTED_APP_SLUG = "codehawk-app";

export const TOKEN_PERMISSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  contents: Object.freeze(["read", "write"]),
  pull_requests: Object.freeze(["read", "write"]),
  issues: Object.freeze(["read", "write"]),
  deployments: Object.freeze(["read"]),
});

export const TOKEN_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  "invalid_permissions": "Pass permissions as a nonempty JSON object, such as {\"contents\":\"read\"}.",
  "permission_not_allowed": "Requested permission is not allowed. Code Hawk workflows request contents, pull_requests and issues within their fixed slice.",
  "app_id_required": "A private key was given without app-id. Pass your own App ID with it, or remove the key to use the hosted CodeHawk App.",
  "invalid_worker_url": "worker-url must be an https URL without credentials, query or fragment.",
  "missing_repository": "GITHUB_REPOSITORY is not set.",
  "oidc_unavailable": "This job has no OIDC token. Give the job and its caller id-token: write. Pull requests from forks and Dependabot never get one.",
  "oidc_failed": "GitHub did not return an OIDC token. Try the run again.",
  "worker_unreachable": "The token Worker could not be reached. Try the run again.",
  "invalid_response": "The token Worker returned a response Code Hawk cannot use.",
  "unexpected_response": "The token Worker returned an unknown error.",
  "missing_token": "The token Worker received no OIDC token.",
  "invalid_token": "The token Worker did not accept the OIDC token. Check that worker-url points at a Code Hawk token Worker.",
  "token_expired": "The OIDC token expired before the token Worker checked it. Try the run again.",
  "token_not_yet_valid": "The OIDC token is not valid yet. Check the runner clock and try again.",
  "invalid_claims": "The OIDC token lacks claims Code Hawk needs, such as a pull request ref.",
  "invalid_request": "The token Worker refused the request body.",
  "pull_requests_permission_required": "Pull request events need pull_requests read or write in permissions.",
  "permissions_required": "Pass a nonempty permissions object.",
  "payload_too_large": "The token request is too large.",
  "repository_mismatch": "A token is only issued for the repository the workflow runs in.",
  "event_not_allowed": "Tokens are not issued to pull_request_target workflows.",
  "fork_pull_request": "Tokens are not issued to pull requests from forks.",
  "not_installed": "Install the CodeHawk App on this repository, or pass your own app-id and private-key.",
  "replayed_token": "This OIDC token was already used. Try the run again.",
  "rate_limited": "Too many token requests for this installation. Try the run again shortly.",
  "github_error": "GitHub did not issue a token. Try the run again shortly.",
  "not_configured": "The token Worker is not configured. Report this to the Worker owner.",
  workflow_not_allowed: "The hosted token Worker serves only Code Hawk's reusable workflows at a release. Call a released workflow, or pass your own app-id and private-key.",
  workflow_event_not_allowed: "This Code Hawk workflow does not receive tokens for this event.",
  installation_denied: "This installation may not use the hosted token Worker. Contact the Worker owner, or pass your own app-id and private-key.",
  ip_rate_limited: "Too many token requests from this runner address. Try the run again shortly.",
  permission_not_granted: "The CodeHawk App installation has not accepted the permissions this job needs. An owner must accept them in the installation settings.",
  service_paused: "The hosted token Worker is paused. Try again later, or pass your own app-id and private-key.",
  audience_required: "A custom worker-url needs its own audience input, so its OIDC tokens are never valid for another Worker.",
  app_slug_required: "A custom worker-url did not name its App. Pass app-slug.",
  "not_found": "worker-url does not serve the Code Hawk token endpoint."
});

export const RELATED_LIMIT = 3;
export const RELATED_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  invalid_repositories: "Related repositories must be distinct repository names under this owner.",
  too_many_repositories: "Related context is limited to 3 repositories.",
});
export const RELATED_REASON_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  other_owner: "Related repositories must have the same owner as this repository.",
  same_repository: "A repository cannot be its own related repository.",
  not_installed: "Install the CodeHawk App on the related repository.",
  no_consent_file: "The related repository has no .github/codehawk.json on its default branch.",
  invalid_consent_file: "The related repository's .github/codehawk.json has no valid related_context.allow list.",
  not_allowed: "The related repository's related_context.allow does not list this repository.",
  private_to_public: "A private repository cannot share context with a public one.",
});

export interface TokenDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  setOutput: (name: string, value: string) => void;
}

const WORKER_CODES = new Set([
  "missing_token", "invalid_token", "token_expired", "token_not_yet_valid", "invalid_claims",
  "invalid_request", "pull_requests_permission_required", "permissions_required", "permission_not_allowed",
  "payload_too_large", "repository_mismatch", "event_not_allowed", "fork_pull_request", "not_installed",
  "replayed_token", "rate_limited", "github_error", "not_configured", "not_found",
  "workflow_not_allowed", "workflow_event_not_allowed", "installation_denied", "ip_rate_limited", "permission_not_granted", "service_paused",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(response: Response): Promise<unknown> {
  try { return await response.json(); } catch { return undefined; }
}

export async function runToken(env: Record<string, string | undefined>, deps: TokenDeps): Promise<number> {
  const fail = (code: string, status?: number) => {
    const suffix = status === undefined ? "" : ` (HTTP ${status})`;
    deps.log(`::error title=Code Hawk token::${code}${suffix}: ${TOKEN_ERROR_MESSAGES[code]}`);
    return 1;
  };

  let permissions: unknown;
  try { permissions = JSON.parse(env.CODEHAWK_TOKEN_PERMISSIONS ?? ""); } catch { return fail("invalid_permissions"); }
  if (!isObject(permissions) || Object.keys(permissions).length === 0 ||
      Object.values(permissions).some((level) => typeof level !== "string")) return fail("invalid_permissions");
  for (const [key, level] of Object.entries(permissions)) {
    if (!Object.hasOwn(TOKEN_PERMISSIONS, key) || !TOKEN_PERMISSIONS[key]!.includes(level as string)) {
      return fail("permission_not_allowed");
    }
  }

  if (env.CODEHAWK_HAS_APP_KEY === "true") {
    if (!env.CODEHAWK_APP_ID) return fail("app_id_required");
    deps.setOutput("source", "app-key");
    return 0;
  }
  if (env.CODEHAWK_APP_ID) {
    deps.log("::notice title=Code Hawk token::app-id is ignored without a private key. Using the hosted CodeHawk App.");
  }

  const endpoint = workerEndpoint(env.CODEHAWK_WORKER_URL, "v1/token");
  if (!endpoint) return fail("invalid_worker_url");
  if (!env.CODEHAWK_OIDC_AUDIENCE && !hostedEndpoint(endpoint)) return fail("audience_required");
  const repository = env.GITHUB_REPOSITORY;
  if (!repository) return fail("missing_repository");
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) return fail("oidc_unavailable");

  const result = await requestToken(env, deps, endpoint, { repository, permissions }, WORKER_CODES);
  if (!result.ok) return fail(result.code, result.status);
  const body = result.body;
  if (!isObject(body) || typeof body.token !== "string" || !body.token || /\s/.test(body.token) ||
      typeof body.expires_at !== "string" || typeof body.repository !== "string" ||
      body.repository.toLowerCase() !== repository.toLowerCase()) return fail("invalid_response");
  if (Object.hasOwn(body, "app_slug") && (typeof body.app_slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,33}$/.test(body.app_slug))) return fail("invalid_response");
  const slug = body.app_slug as string | undefined || env.CODEHAWK_APP_SLUG || (hostedEndpoint(endpoint) ? HOSTED_APP_SLUG : "");
  if (!slug) return fail("app_slug_required");
  deps.log("::add-mask::" + body.token);
  deps.setOutput("token", body.token);
  deps.setOutput("expires-at", body.expires_at);
  deps.setOutput("app-slug", slug);
  deps.setOutput("source", "worker");
  return 0;
}

function hostedEndpoint(endpoint: string): boolean {
  return new URL(endpoint).origin === DEFAULT_WORKER_URL;
}

function workerEndpoint(value: string | undefined, path: string): string | null {
  try {
    const base = new URL(value || DEFAULT_WORKER_URL);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) return null;
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    return new URL(path, base).href;
  } catch { return null; }
}

type TokenAttempt = { ok: true; body: unknown } | { ok: false; code: string; status?: number };

async function requestToken(
  env: Record<string, string | undefined>, deps: TokenDeps, endpoint: string, payload: unknown, codes: ReadonlySet<string>,
): Promise<TokenAttempt> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let oidc: string;
    try {
      const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL!);
      url.searchParams.set("audience", env.CODEHAWK_OIDC_AUDIENCE || (hostedEndpoint(endpoint) ? OIDC_AUDIENCE : ""));
      const response = await deps.fetch(url.href, {
        method: "GET",
        headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) return { ok: false, code: "oidc_failed" };
      const body = await readJson(response);
      if (!isObject(body) || typeof body.value !== "string" || !body.value) return { ok: false, code: "oidc_failed" };
      oidc = body.value;
    } catch { return { ok: false, code: "oidc_failed" }; }
    deps.log("::add-mask::" + oidc);
    let response: Response;
    try {
      response = await deps.fetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${oidc}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
    } catch { return { ok: false, code: "worker_unreachable" }; }
    const body = await readJson(response);
    if (response.status === 200) return { ok: true, body };
    const code = isObject(body) && typeof body.error === "string" && codes.has(body.error) ? body.error : "unexpected_response";
    if (attempt === 0) {
      const retryAfter = response.headers.get("Retry-After") ?? "";
      if ((code === "rate_limited" || code === "ip_rate_limited") && /^\d+$/.test(retryAfter) && Number(retryAfter) >= 1 && Number(retryAfter) <= 60) {
        await deps.sleep(Number(retryAfter) * 1000);
        continue;
      }
      if (code === "github_error") {
        await deps.sleep(5000);
        continue;
      }
    }
    return { ok: false, code, status: response.status };
  }
  return { ok: false, code: "unexpected_response" };
}

const RELATED_WORKER_CODES = new Set([
  "missing_token", "invalid_token", "token_expired", "token_not_yet_valid", "invalid_claims", "invalid_request",
  "payload_too_large", "repository_mismatch", "event_not_allowed", "fork_pull_request", "not_installed",
  "replayed_token", "rate_limited", "github_error", "not_configured", "not_found", "too_many_repositories",
  "workflow_not_allowed", "workflow_event_not_allowed", "installation_denied", "ip_rate_limited", "service_paused",
]);

type RelatedResponse = {
  token: string | null;
  expires_at: string | null;
  repository: string;
  allowed: string[];
  refused: { repository: string; reason: string }[];
};

function isRelatedResponse(body: unknown, repository: string, names: string[]): body is RelatedResponse {
  if (!isObject(body) || typeof body.repository !== "string" || body.repository.toLowerCase() !== repository.toLowerCase() ||
      !Array.isArray(body.allowed) || !body.allowed.every((name) => typeof name === "string") || !Array.isArray(body.refused)) return false;
  const seen: string[] = [...body.allowed];
  for (const entry of body.refused) {
    if (!isObject(entry) || typeof entry.repository !== "string" || typeof entry.reason !== "string" ||
        !Object.hasOwn(RELATED_REASON_MESSAGES, entry.reason)) return false;
    seen.push(entry.repository);
  }
  const lower = seen.map((name) => name.toLowerCase());
  const requested = new Set(names.map((name) => name.toLowerCase()));
  if (lower.length !== requested.size || new Set(lower).size !== lower.length || !lower.every((name) => requested.has(name))) return false;
  return body.token === null ? body.expires_at === null && body.allowed.length === 0 :
    typeof body.token === "string" && body.token.length > 0 && !/\s/.test(body.token) && typeof body.expires_at === "string" && body.allowed.length > 0;
}

export async function runRelatedToken(env: Record<string, string | undefined>, deps: TokenDeps): Promise<number> {
  const fail = (code: string, status?: number) => {
    const suffix = status === undefined ? "" : ` (HTTP ${status})`;
    deps.log(`::error title=Code Hawk related token::${code}${suffix}: ${RELATED_ERROR_MESSAGES[code] ?? TOKEN_ERROR_MESSAGES[code]}`);
    return 1;
  };
  const names = (env.CODEHAWK_RELATED_REPOSITORIES ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  if (!names.length || names.some((name) => !/^[A-Za-z0-9._-]{1,100}$/.test(name)) ||
      new Set(names.map((name) => name.toLowerCase())).size !== names.length) return fail("invalid_repositories");
  if (names.length > RELATED_LIMIT) return fail("too_many_repositories");
  const endpoint = workerEndpoint(env.CODEHAWK_WORKER_URL, "v1/token/related");
  if (!endpoint) return fail("invalid_worker_url");
  if (!env.CODEHAWK_OIDC_AUDIENCE && !hostedEndpoint(endpoint)) return fail("audience_required");
  const repository = env.GITHUB_REPOSITORY;
  if (!repository) return fail("missing_repository");
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) return fail("oidc_unavailable");
  const owner = repository.split("/")[0]!;
  const repositories = names.map((name) => `${owner}/${name}`);
  const result = await requestToken(env, deps, endpoint, { repository, repositories }, RELATED_WORKER_CODES);
  if (!result.ok) return fail(result.code, result.status);
  const body = result.body;
  if (!isRelatedResponse(body, repository, repositories)) return fail("invalid_response");
  if (body.token) deps.log("::add-mask::" + body.token);
  for (const entry of body.refused) {
    deps.log(`::notice title=Code Hawk related::${entry.repository} refused (${entry.reason}): ${RELATED_REASON_MESSAGES[entry.reason]}`);
  }
  deps.setOutput("token", body.token ?? "");
  deps.setOutput("allowed", body.allowed.join(","));
  deps.setOutput("refused", body.refused.map((entry) => entry.repository).join(","));
  return 0;
}
