import { test } from "vitest";
import assert from "node:assert/strict";
import {
  DEFAULT_WORKER_URL, HOSTED_APP_SLUG, OIDC_AUDIENCE, TOKEN_ERROR_MESSAGES, TOKEN_PERMISSIONS, runToken,
  type TokenDeps,
} from "./token.ts";

const OIDC_URL = "https://oidc.example.test/token?api-version=2.0";
const OIDC_REQUEST_TOKEN = "request-bearer-fixture";
const OIDC_VALUE = "oidc-jwt-fixture";
const ISSUED = "ghs_issuedfixture";

type Call = { url: string; method: string; headers: Record<string, string>; body?: string | undefined };

function harness({ worker, oidc }: {
  worker?: (call: Call, attempt: number) => Response;
  oidc?: (call: Call) => Response;
} = {}) {
  const calls: Call[] = [];
  const log: string[] = [];
  const outputs: [string, string][] = [];
  const sleeps: number[] = [];
  const events: string[] = [];
  let workerAttempts = 0;
  let oidcCount = 0;
  const deps: TokenDeps = {
    fetch: async (input, init = {}) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const call: Call = { url, method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : String(init.body) };
      calls.push(call);
      if (url.startsWith("https://oidc.example.test/")) {
        oidcCount++;
        return oidc ? oidc(call) : Response.json({ value: `${OIDC_VALUE}-${oidcCount}` });
      }
      workerAttempts++;
      return worker ? worker(call, workerAttempts) : Response.json({ token: ISSUED, expires_at: "2026-11-23T10:00:00Z", repository: "octo-org/widgets" });
    },
    sleep: async (ms) => { sleeps.push(ms); },
    log: (line) => { log.push(line); events.push(`log:${line}`); },
    setOutput: (name, value) => { outputs.push([name, value]); events.push(`out:${name}`); },
  };
  return { deps, calls, log, outputs, sleeps, events };
}

const baseEnv = {
  CODEHAWK_TOKEN_PERMISSIONS: '{"contents":"read","pull_requests":"write"}',
  CODEHAWK_WORKER_URL: "",
  CODEHAWK_APP_ID: "",
  CODEHAWK_HAS_APP_KEY: "false",
  CODEHAWK_APP_SLUG: "",
  GITHUB_REPOSITORY: "octo-org/widgets",
  ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: OIDC_REQUEST_TOKEN,
};

const errorLine = (code: string, status?: number) =>
  `::error title=Code Hawk token::${code}${status === undefined ? "" : ` (HTTP ${status})`}: ${TOKEN_ERROR_MESSAGES[code]}`;

const workerError = (code: string, status: number, headers: Record<string, string> = {}) =>
  () => Response.json({ error: code, message: "remote text that must not be printed" }, { status, headers });

test("constants match the live Worker, the OIDC audience, the hosted App and the Worker allowlist", () => {
  assert.equal(DEFAULT_WORKER_URL, "https://token.codehawk.app");
  assert.equal(OIDC_AUDIENCE, "codehawk");
  assert.equal(HOSTED_APP_SLUG, "codehawk-app");
  assert.deepEqual(JSON.parse(JSON.stringify(TOKEN_PERMISSIONS)), {
    contents: ["read", "write"], pull_requests: ["read", "write"], issues: ["read", "write"], deployments: ["read"],
  });
  assert.ok(Object.isFrozen(TOKEN_PERMISSIONS));
});

test("every error code has the exact message from the contract", () => {
  assert.deepEqual({ ...TOKEN_ERROR_MESSAGES }, {
    invalid_permissions: 'Pass permissions as a nonempty JSON object, such as {"contents":"read"}.',
    permission_not_allowed: "Requested permission is not allowed. Code Hawk workflows request contents, pull_requests and issues within their fixed slice.",
    app_id_required: "A private key was given without app-id. Pass your own App ID with it, or remove the key to use the hosted CodeHawk App.",
    invalid_worker_url: "worker-url must be an https URL without credentials, query or fragment.",
    missing_repository: "GITHUB_REPOSITORY is not set.",
    oidc_unavailable: "This job has no OIDC token. Give the job and its caller id-token: write. Pull requests from forks and Dependabot never get one.",
    oidc_failed: "GitHub did not return an OIDC token. Try the run again.",
    worker_unreachable: "The token Worker could not be reached. Try the run again.",
    invalid_response: "The token Worker returned a response Code Hawk cannot use.",
    unexpected_response: "The token Worker returned an unknown error.",
    missing_token: "The token Worker received no OIDC token.",
    invalid_token: "The token Worker did not accept the OIDC token. Check that worker-url points at a Code Hawk token Worker.",
    token_expired: "The OIDC token expired before the token Worker checked it. Try the run again.",
    token_not_yet_valid: "The OIDC token is not valid yet. Check the runner clock and try again.",
    invalid_claims: "The OIDC token lacks claims Code Hawk needs, such as a pull request ref.",
    invalid_request: "The token Worker refused the request body.",
    pull_requests_permission_required: "Pull request events need pull_requests read or write in permissions.",
    permissions_required: "Pass a nonempty permissions object.",
    payload_too_large: "The token request is too large.",
    repository_mismatch: "A token is only issued for the repository the workflow runs in.",
    event_not_allowed: "Tokens are not issued to pull_request_target workflows.",
    fork_pull_request: "Tokens are not issued to pull requests from forks.",
    not_installed: "Install the CodeHawk App on this repository, or pass your own app-id and private-key.",
    replayed_token: "This OIDC token was already used. Try the run again.",
    rate_limited: "Too many token requests for this installation. Try the run again shortly.",
    github_error: "GitHub did not issue a token. Try the run again shortly.",
    not_configured: "The token Worker is not configured. Report this to the Worker owner.",
    not_found: "worker-url does not serve the Code Hawk token endpoint.",
    workflow_not_allowed: "The hosted token Worker serves only Code Hawk's reusable workflows at a release. Call a released workflow, or pass your own app-id and private-key.",
    workflow_event_not_allowed: "This Code Hawk workflow does not receive tokens for this event.",
    installation_denied: "This installation may not use the hosted token Worker. Contact the Worker owner, or pass your own app-id and private-key.",
    ip_rate_limited: "Too many token requests from this runner address. Try the run again shortly.",
    permission_not_granted: "The CodeHawk App installation has not accepted the permissions this job needs. An owner must accept them in the installation settings.",
    service_paused: "The hosted token Worker is paused. Try again later, or pass your own app-id and private-key.",
    audience_required: "A custom worker-url needs its own audience input, so its OIDC tokens are never valid for another Worker.",
    app_slug_required: "A custom worker-url did not name its App. Pass app-slug.",
  });
});

test("a successful exchange requests the OIDC token for the codehawk audience and posts the exact slice", async () => {
  const h = harness();
  assert.equal(await runToken(baseEnv, h.deps), 0);
  assert.equal(h.calls.length, 2);
  const [oidc, exchange] = h.calls;
  const oidcUrl = new URL(oidc!.url);
  assert.equal(oidcUrl.origin + oidcUrl.pathname, "https://oidc.example.test/token");
  assert.equal(oidcUrl.searchParams.get("api-version"), "2.0", "the runner's own query stays");
  assert.equal(oidcUrl.searchParams.get("audience"), "codehawk");
  assert.equal(oidc!.method, "GET");
  assert.equal(oidc!.headers.authorization, `Bearer ${OIDC_REQUEST_TOKEN}`);
  assert.equal(exchange!.url, "https://token.codehawk.app/v1/token");
  assert.equal(exchange!.method, "POST");
  assert.equal(exchange!.headers.authorization, `Bearer ${OIDC_VALUE}-1`);
  assert.equal(exchange!.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(exchange!.body!), { repository: "octo-org/widgets", permissions: { contents: "read", pull_requests: "write" } });
  assert.deepEqual(h.outputs, [["token", ISSUED], ["expires-at", "2026-11-23T10:00:00Z"], ["app-slug", "codehawk-app"], ["source", "worker"]]);
});

test("both the OIDC token and the issued token are masked before any output, and neither appears in other lines", async () => {
  const h = harness();
  assert.equal(await runToken(baseEnv, h.deps), 0);
  const maskOidc = h.events.indexOf(`log:::add-mask::${OIDC_VALUE}-1`);
  const maskToken = h.events.indexOf(`log:::add-mask::${ISSUED}`);
  const firstOutput = h.events.findIndex((event) => event.startsWith("out:"));
  assert.ok(maskOidc >= 0 && maskToken >= 0, "both values are masked");
  assert.ok(maskOidc < firstOutput && maskToken < firstOutput, "masks come before outputs");
  for (const line of h.log) {
    if (line.startsWith("::add-mask::")) continue;
    assert.ok(!line.includes(ISSUED) && !line.includes(OIDC_VALUE) && !line.includes(OIDC_REQUEST_TOKEN), line);
  }
});

test("a custom worker-url and App slug are used, with or without a path prefix", async () => {
  for (const [base, endpoint] of [
    ["https://tokens.example.test", "https://tokens.example.test/v1/token"],
    ["https://tokens.example.test/", "https://tokens.example.test/v1/token"],
    ["https://tokens.example.test/prefix", "https://tokens.example.test/prefix/v1/token"],
  ]) {
    const h = harness();
    assert.equal(await runToken({ ...baseEnv, CODEHAWK_WORKER_URL: base, CODEHAWK_OIDC_AUDIENCE: "own-worker", CODEHAWK_APP_SLUG: "own-app" }, h.deps), 0);
    assert.equal(h.calls[1]!.url, endpoint);
    assert.deepEqual(h.outputs.find(([name]) => name === "app-slug"), ["app-slug", "own-app"]);
  }
});

test("worker-url must be https with no credentials, query or fragment, checked before any request", async () => {
  for (const url of ["http://tokens.example.test", "https://user:pw@tokens.example.test", "https://tokens.example.test/?a=1", "https://tokens.example.test/#x", "not a url"]) {
    const h = harness();
    assert.equal(await runToken({ ...baseEnv, CODEHAWK_WORKER_URL: url }, h.deps), 1, url);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.log, [errorLine("invalid_worker_url")]);
    assert.deepEqual(h.outputs, []);
  }
});

test("permissions are validated locally against the Worker allowlist before any request", async () => {
  for (const [value, code] of [
    ["", "invalid_permissions"], ["not json", "invalid_permissions"], ["[]", "invalid_permissions"], ["{}", "invalid_permissions"],
    ['"contents"', "invalid_permissions"], ['{"contents":1}', "invalid_permissions"],
    ['{"workflows":"write"}', "permission_not_allowed"], ['{"deployments":"write"}', "permission_not_allowed"],
    ['{"contents":"admin"}', "permission_not_allowed"], ['{"administration":"read"}', "permission_not_allowed"],
  ] as const) {
    const h = harness();
    assert.equal(await runToken({ ...baseEnv, CODEHAWK_TOKEN_PERMISSIONS: value }, h.deps), 1, value);
    assert.deepEqual(h.calls, [], value);
    assert.deepEqual(h.log, [errorLine(code)], value);
  }
});

test("with a private key the step only selects the App key path and makes no request", async () => {
  const h = harness();
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_HAS_APP_KEY: "true", CODEHAWK_APP_ID: "123", ACTIONS_ID_TOKEN_REQUEST_URL: "" }, h.deps), 0);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.outputs, [["source", "app-key"]]);
  assert.deepEqual(h.log, []);
});

test("the App key path still validates permissions, and a key without app-id fails", async () => {
  const bad = harness();
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_HAS_APP_KEY: "true", CODEHAWK_APP_ID: "123", CODEHAWK_TOKEN_PERMISSIONS: '{"workflows":"write"}' }, bad.deps), 1);
  assert.deepEqual(bad.log, [errorLine("permission_not_allowed")]);
  const noId = harness();
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_HAS_APP_KEY: "true" }, noId.deps), 1);
  assert.deepEqual(noId.calls, []);
  assert.deepEqual(noId.log, [errorLine("app_id_required")]);
  assert.deepEqual(noId.outputs, []);
});

test("an app-id without a key uses the hosted App and says so once", async () => {
  const h = harness();
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_APP_ID: "5882014" }, h.deps), 0);
  assert.equal(h.log.filter((line) => line.startsWith("::notice")).length, 1);
  assert.ok(h.log.includes("::notice title=Code Hawk token::app-id is ignored without a private key. Using the hosted CodeHawk App."));
  assert.deepEqual(h.outputs.at(-1), ["source", "worker"]);
});

test("missing OIDC request variables fail with oidc_unavailable and no request", async () => {
  for (const missing of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
    const h = harness();
    assert.equal(await runToken({ ...baseEnv, [missing]: "" }, h.deps), 1);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.log, [errorLine("oidc_unavailable")]);
  }
  const noRepo = harness();
  assert.equal(await runToken({ ...baseEnv, GITHUB_REPOSITORY: "" }, noRepo.deps), 1);
  assert.deepEqual(noRepo.log, [errorLine("missing_repository")]);
});

test("a failed or empty OIDC response fails with oidc_failed before the Worker is called", async () => {
  for (const response of [() => new Response("no", { status: 500 }), () => Response.json({}), () => Response.json({ value: "" }), () => new Response("not json")]) {
    const h = harness({ oidc: response });
    assert.equal(await runToken(baseEnv, h.deps), 1);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.log, [errorLine("oidc_failed")]);
  }
});

test("a network failure reaching the Worker fails with worker_unreachable", async () => {
  const h = harness();
  const fetch = h.deps.fetch;
  h.deps.fetch = async (input, init) => {
    if (String(input).includes("/v1/token")) throw new TypeError("fetch failed");
    return fetch(input, init);
  };
  assert.equal(await runToken(baseEnv, h.deps), 1);
  assert.deepEqual(h.log.filter((line) => line.startsWith("::error")), [errorLine("worker_unreachable")]);
  assert.deepEqual(h.outputs, []);
});

test("each Worker error code fails with its own message and HTTP status, never the remote message", async () => {
  const codes: [string, number][] = [
    ["missing_token", 401], ["invalid_token", 401], ["token_expired", 401], ["token_not_yet_valid", 401], ["invalid_claims", 401],
    ["invalid_request", 400], ["pull_requests_permission_required", 400], ["permissions_required", 400],
    ["permission_not_allowed", 403], ["payload_too_large", 413], ["repository_mismatch", 403], ["event_not_allowed", 403],
    ["fork_pull_request", 403], ["not_installed", 403], ["replayed_token", 409], ["not_configured", 503], ["not_found", 404],
  ];
  for (const [code, status] of codes) {
    const h = harness({ worker: workerError(code, status) });
    assert.equal(await runToken(baseEnv, h.deps), 1, code);
    assert.equal(h.calls.length, 2, `${code} is not retried`);
    assert.deepEqual(h.log.filter((line) => line.startsWith("::error")), [errorLine(code, status)], code);
    assert.ok(!h.log.some((line) => line.includes("remote text")), code);
    assert.deepEqual(h.outputs, [], code);
  }
});

test("unknown codes, webhook codes and non-JSON errors are reported as unexpected_response", async () => {
  for (const response of [workerError("invalid_signature", 401), workerError("something_new", 418), () => new Response("<html>", { status: 500 })]) {
    const h = harness({ worker: response });
    assert.equal(await runToken(baseEnv, h.deps), 1);
    const status = response().status;
    assert.deepEqual(h.log.filter((line) => line.startsWith("::error")), [errorLine("unexpected_response", status)]);
  }
});

test("a 200 without a usable token or for another repository is invalid_response and nothing is output", async () => {
  for (const body of [
    {}, { token: "", expires_at: "x", repository: "octo-org/widgets" }, { token: "has space", expires_at: "x", repository: "octo-org/widgets" },
    { token: ISSUED, repository: "octo-org/widgets" }, { token: ISSUED, expires_at: "x", repository: "octo-org/other" },
  ]) {
    const h = harness({ worker: () => Response.json(body) });
    assert.equal(await runToken(baseEnv, h.deps), 1, JSON.stringify(body));
    assert.deepEqual(h.log.filter((line) => line.startsWith("::error")), [errorLine("invalid_response")]);
    assert.deepEqual(h.outputs, []);
  }
  const h = harness({ worker: () => new Response("not json", { status: 200 }) });
  assert.equal(await runToken(baseEnv, h.deps), 1);
  assert.deepEqual(h.log.filter((line) => line.startsWith("::error")), [errorLine("invalid_response")]);
});

test("the repository comparison ignores case like the Worker", async () => {
  const h = harness({ worker: () => Response.json({ token: ISSUED, expires_at: "x", repository: "Octo-Org/Widgets" }) });
  assert.equal(await runToken(baseEnv, h.deps), 0);
});

test("rate_limited is retried once after Retry-After with a fresh OIDC token, up to 60 seconds", async () => {
  const h = harness({ worker: (_call, attempt) => attempt === 1 ? workerError("rate_limited", 429, { "Retry-After": "7" })() : Response.json({ token: ISSUED, expires_at: "x", repository: "octo-org/widgets" }) });
  assert.equal(await runToken(baseEnv, h.deps), 0);
  assert.deepEqual(h.sleeps, [7000]);
  const exchanges = h.calls.filter((call) => call.url.endsWith("/v1/token"));
  assert.equal(exchanges.length, 2);
  assert.equal(exchanges[0]!.headers.authorization, `Bearer ${OIDC_VALUE}-1`);
  assert.equal(exchanges[1]!.headers.authorization, `Bearer ${OIDC_VALUE}-2`, "a consumed jti is never resent");
  assert.ok(h.log.includes(`::add-mask::${OIDC_VALUE}-2`));
});

test("rate_limited without a usable Retry-After, or above 60 seconds, fails at once", async () => {
  for (const headers of [{}, { "Retry-After": "61" }, { "Retry-After": "0" }, { "Retry-After": "soon" }]) {
    const h = harness({ worker: workerError("rate_limited", 429, headers) });
    assert.equal(await runToken(baseEnv, h.deps), 1);
    assert.deepEqual(h.sleeps, []);
    assert.deepEqual(h.log.filter((line) => line.startsWith("::error")), [errorLine("rate_limited", 429)]);
  }
});

test("github_error is retried once after five seconds, and a second failure fails", async () => {
  const recovered = harness({ worker: (_call, attempt) => attempt === 1 ? workerError("github_error", 502)() : Response.json({ token: ISSUED, expires_at: "x", repository: "octo-org/widgets" }) });
  assert.equal(await runToken(baseEnv, recovered.deps), 0);
  assert.deepEqual(recovered.sleeps, [5000]);
  const failed = harness({ worker: workerError("github_error", 502) });
  assert.equal(await runToken(baseEnv, failed.deps), 1);
  assert.deepEqual(failed.sleeps, [5000]);
  assert.equal(failed.calls.filter((call) => call.url.endsWith("/v1/token")).length, 2);
  assert.deepEqual(failed.log.filter((line) => line.startsWith("::error")), [errorLine("github_error", 502)]);
});

// Contract 14 (hardening).
test("contract 14: the new Worker codes fail with their own message and are not retried", async () => {
  for (const [code, status] of [
    ["workflow_not_allowed", 403], ["workflow_event_not_allowed", 403], ["installation_denied", 403],
    ["permission_not_granted", 403], ["service_paused", 503],
  ] as const) {
    const h = harness({ worker: workerError(code, status) });
    assert.equal(await runToken(baseEnv, h.deps), 1, code);
    assert.equal(h.calls.length, 2, `${code} is not retried`);
    assert.deepEqual(h.sleeps, [], code);
    assert.deepEqual(h.log.filter((line) => line.startsWith("::error")), [errorLine(code, status)], code);
    assert.ok(!h.log.some((line) => line.includes("remote text")), code);
  }
});

test("contract 14: ip_rate_limited is retried once after Retry-After with a fresh OIDC token, like rate_limited", async () => {
  const h = harness({ worker: (_call, attempt) => attempt === 1 ? workerError("ip_rate_limited", 429, { "Retry-After": "60" })() : Response.json({ token: ISSUED, expires_at: "x", repository: "octo-org/widgets" }) });
  assert.equal(await runToken(baseEnv, h.deps), 0);
  assert.deepEqual(h.sleeps, [60000]);
  const exchanges = h.calls.filter((call) => call.url.endsWith("/v1/token"));
  assert.equal(exchanges[1]!.headers.authorization, `Bearer ${OIDC_VALUE}-2`);
  const failed = harness({ worker: workerError("ip_rate_limited", 429, { "Retry-After": "61" }) });
  assert.equal(await runToken(baseEnv, failed.deps), 1);
  assert.deepEqual(failed.log.filter((line) => line.startsWith("::error")), [errorLine("ip_rate_limited", 429)]);
});

test("contract 14: permissions outside every workflow slice are refused locally on both paths", async () => {
  for (const value of ['{"metadata":"read"}', '{"actions":"read"}', '{"checks":"read"}']) {
    for (const keyPath of [false, true]) {
      const h = harness();
      const env = keyPath ? { ...baseEnv, CODEHAWK_TOKEN_PERMISSIONS: value, CODEHAWK_HAS_APP_KEY: "true", CODEHAWK_APP_ID: "77" } : { ...baseEnv, CODEHAWK_TOKEN_PERMISSIONS: value };
      assert.equal(await runToken(env, h.deps), 1, value);
      assert.deepEqual(h.calls, [], value);
      assert.deepEqual(h.log, [errorLine("permission_not_allowed")], value);
    }
  }
});

test("contract 14: a custom worker-url needs its own audience, the hosted URLs default to codehawk", async () => {
  const custom = harness();
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_WORKER_URL: "https://hawk.example.test" }, custom.deps), 1);
  assert.deepEqual(custom.calls, []);
  assert.deepEqual(custom.log, [errorLine("audience_required")]);
  assert.equal(TOKEN_ERROR_MESSAGES.audience_required, "A custom worker-url needs its own audience input, so its OIDC tokens are never valid for another Worker.");
  const own = harness({ worker: () => Response.json({ token: ISSUED, expires_at: "x", repository: "octo-org/widgets", app_slug: "my-hawk" }) });
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_WORKER_URL: "https://hawk.example.test", CODEHAWK_OIDC_AUDIENCE: "my-hawk-worker" }, own.deps), 0);
  assert.match(own.calls[0]!.url, /[?&]audience=my-hawk-worker(&|$)/);
  for (const url of ["", DEFAULT_WORKER_URL, "https://token.codehawk.app"]) {
    const hosted = harness();
    assert.equal(await runToken({ ...baseEnv, CODEHAWK_WORKER_URL: url }, hosted.deps), 0, url);
    assert.match(hosted.calls[0]!.url, /[?&]audience=codehawk(&|$)/, url);
  }
});

test("contract 14: the App slug comes from the Worker response, then the input, then the hosted default", async () => {
  const fromWorker = harness({ worker: () => Response.json({ token: ISSUED, expires_at: "x", repository: "octo-org/widgets", app_slug: "my-hawk" }) });
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_APP_SLUG: "ignored-input" }, fromWorker.deps), 0);
  assert.ok(fromWorker.outputs.some(([name, value]) => name === "app-slug" && value === "my-hawk"));
  const fromInput = harness();
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_APP_SLUG: "input-hawk" }, fromInput.deps), 0);
  assert.ok(fromInput.outputs.some(([name, value]) => name === "app-slug" && value === "input-hawk"));
  const bad = harness({ worker: () => Response.json({ token: ISSUED, expires_at: "x", repository: "octo-org/widgets", app_slug: "Bad Slug!" }) });
  assert.equal(await runToken(baseEnv, bad.deps), 1);
  assert.deepEqual(bad.log.filter((line) => line.startsWith("::error")), [errorLine("invalid_response")]);
  const unknown = harness({ worker: () => Response.json({ token: ISSUED, expires_at: "x", repository: "octo-org/widgets" }) });
  assert.equal(await runToken({ ...baseEnv, CODEHAWK_WORKER_URL: "https://hawk.example.test", CODEHAWK_OIDC_AUDIENCE: "aud" }, unknown.deps), 1);
  assert.deepEqual(unknown.log.filter((line) => line.startsWith("::error")), [errorLine("app_slug_required")]);
});
