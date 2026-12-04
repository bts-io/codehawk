import { test } from "vitest";
import assert from "node:assert/strict";
import {
  RELATED_ERROR_MESSAGES, RELATED_LIMIT, RELATED_REASON_MESSAGES, TOKEN_ERROR_MESSAGES, runRelatedToken, type TokenDeps,
} from "./token.ts";

const OIDC_URL = "https://oidc.example.test/token?api-version=2.0";
const OIDC_REQUEST_TOKEN = "request-bearer-fixture";
const OIDC_VALUE = "oidc-jwt-fixture";
const ISSUED = "ghs_relatedfixture";

type Call = { url: string; method: string; headers: Record<string, string>; body?: string | undefined };

const ok = (overrides: Record<string, unknown> = {}) => Response.json({
  token: ISSUED, expires_at: "2026-11-23T10:00:00Z", repository: "octo-org/widgets",
  allowed: ["octo-org/lib"], refused: [{ repository: "octo-org/api", reason: "not_allowed" }], ...overrides,
});

function harness({ worker, oidc }: { worker?: (call: Call, attempt: number) => Response; oidc?: (call: Call) => Response } = {}) {
  const calls: Call[] = [];
  const log: string[] = [];
  const outputs: [string, string][] = [];
  const sleeps: number[] = [];
  const events: string[] = [];
  let attempts = 0;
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
      attempts++;
      return worker ? worker(call, attempts) : ok();
    },
    sleep: async (ms) => { sleeps.push(ms); },
    log: (line) => { log.push(line); events.push(`log:${line}`); },
    setOutput: (name, value) => { outputs.push([name, value]); events.push(`out:${name}`); },
  };
  return { deps, calls, log, outputs, sleeps, events };
}

const baseEnv = {
  CODEHAWK_TOKEN_MODE: "related",
  CODEHAWK_RELATED_REPOSITORIES: "lib,api",
  CODEHAWK_WORKER_URL: "",
  GITHUB_REPOSITORY: "octo-org/widgets",
  ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: OIDC_REQUEST_TOKEN,
};

const message = (code: string) => RELATED_ERROR_MESSAGES[code] ?? TOKEN_ERROR_MESSAGES[code];
const errorLine = (code: string, status?: number) =>
  `::error title=Code Hawk related token::${code}${status === undefined ? "" : ` (HTTP ${status})`}: ${message(code)}`;

test("constants: the limit, the local messages and one message per refusal reason", () => {
  assert.equal(RELATED_LIMIT, 3);
  assert.deepEqual({ ...RELATED_ERROR_MESSAGES }, {
    invalid_repositories: "Related repositories must be distinct repository names under this owner.",
    too_many_repositories: "Related context is limited to 3 repositories.",
  });
  assert.deepEqual({ ...RELATED_REASON_MESSAGES }, {
    other_owner: "Related repositories must have the same owner as this repository.",
    same_repository: "A repository cannot be its own related repository.",
    not_installed: "Install the CodeHawk App on the related repository.",
    no_consent_file: "The related repository has no .github/codehawk.json on its default branch.",
    invalid_consent_file: "The related repository's .github/codehawk.json has no valid related_context.allow list.",
    not_allowed: "The related repository's related_context.allow does not list this repository.",
    private_to_public: "A private repository cannot share context with a public one.",
  });
  assert.ok(Object.isFrozen(RELATED_ERROR_MESSAGES) && Object.isFrozen(RELATED_REASON_MESSAGES));
});

test("requests the related form with full names under the caller's owner and a fresh OIDC token", async () => {
  const h = harness();
  assert.equal(await runRelatedToken(baseEnv, h.deps), 0);
  assert.equal(h.calls.length, 2);
  const [oidc, request] = h.calls;
  assert.equal(new URL(oidc!.url).searchParams.get("audience"), "codehawk");
  assert.equal(new URL(oidc!.url).searchParams.get("api-version"), "2.0");
  assert.equal(request!.url, "https://token.codehawk.app/v1/token/related");
  assert.equal(request!.method, "POST");
  assert.equal(request!.headers.authorization, `Bearer ${OIDC_VALUE}-1`);
  assert.equal(request!.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(request!.body!), { repository: "octo-org/widgets", repositories: ["octo-org/lib", "octo-org/api"] });
});

test("a custom worker-url keeps its path prefix", async () => {
  const h = harness();
  assert.equal(await runRelatedToken({ ...baseEnv, CODEHAWK_WORKER_URL: "https://worker.example.test/prefix", CODEHAWK_OIDC_AUDIENCE: "custom-worker" }, h.deps), 0);
  assert.equal(h.calls[1]!.url, "https://worker.example.test/prefix/v1/token/related");
  assert.equal(new URL(h.calls[0]!.url).searchParams.get("audience"), "custom-worker");
});

test("success masks the token first, notes each refusal, then sets token, allowed and refused in order", async () => {
  const h = harness();
  assert.equal(await runRelatedToken(baseEnv, h.deps), 0);
  assert.deepEqual(h.log, [
    `::add-mask::${OIDC_VALUE}-1`,
    `::add-mask::${ISSUED}`,
    `::notice title=Code Hawk related::octo-org/api refused (not_allowed): ${RELATED_REASON_MESSAGES.not_allowed}`,
  ]);
  assert.deepEqual(h.outputs, [["token", ISSUED], ["allowed", "octo-org/lib"], ["refused", "octo-org/api"]]);
  for (const line of h.log.filter((l) => !l.startsWith("::add-mask::"))) {
    assert.ok(!line.includes(ISSUED) && !line.includes(OIDC_VALUE) && !line.includes(OIDC_REQUEST_TOKEN), line);
  }
});

test("nothing allowed: no token, an empty token output, and every refusal noted", async () => {
  const h = harness({ worker: () => ok({ token: null, expires_at: null, allowed: [], refused: [
    { repository: "octo-org/lib", reason: "no_consent_file" }, { repository: "octo-org/api", reason: "not_installed" }] }) });
  assert.equal(await runRelatedToken(baseEnv, h.deps), 0);
  assert.deepEqual(h.log, [
    `::add-mask::${OIDC_VALUE}-1`,
    `::notice title=Code Hawk related::octo-org/lib refused (no_consent_file): ${RELATED_REASON_MESSAGES.no_consent_file}`,
    `::notice title=Code Hawk related::octo-org/api refused (not_installed): ${RELATED_REASON_MESSAGES.not_installed}`,
  ]);
  assert.deepEqual(h.outputs, [["token", ""], ["allowed", ""], ["refused", "octo-org/lib,octo-org/api"]]);
});

test("names are trimmed, and empty entries between commas are dropped", async () => {
  const h = harness();
  assert.equal(await runRelatedToken({ ...baseEnv, CODEHAWK_RELATED_REPOSITORIES: " lib , ,api," }, h.deps), 0);
  assert.deepEqual(JSON.parse(h.calls[1]!.body!).repositories, ["octo-org/lib", "octo-org/api"]);
});

for (const [value, code] of [
  ["", "invalid_repositories"],
  [" , ", "invalid_repositories"],
  ["other-org/lib", "invalid_repositories"],
  ["lib,LIB", "invalid_repositories"],
  ["li b", "invalid_repositories"],
  ["a,b,c,d", "too_many_repositories"],
] as const) {
  test(`local check: ${JSON.stringify(value)} fails ${code} without any request`, async () => {
    const h = harness();
    assert.equal(await runRelatedToken({ ...baseEnv, CODEHAWK_RELATED_REPOSITORIES: value }, h.deps), 1);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.log, [errorLine(code)]);
    assert.deepEqual(h.outputs, []);
  });
}

for (const [env, code] of [
  [{ CODEHAWK_WORKER_URL: "http://worker.example.test" }, "invalid_worker_url"],
  [{ GITHUB_REPOSITORY: "" }, "missing_repository"],
  [{ ACTIONS_ID_TOKEN_REQUEST_URL: "" }, "oidc_unavailable"],
] as const) {
  test(`local check: ${code} without any request`, async () => {
    const h = harness();
    assert.equal(await runRelatedToken({ ...baseEnv, ...env }, h.deps), 1);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.log, [errorLine(code)]);
  });
}

for (const [name, body] of [
  ["a repository that is not the caller", { repository: "octo-org/other" }],
  ["an allowed name that was not requested", { allowed: ["octo-org/zzz"] }],
  ["a refusal with an unknown reason", { refused: [{ repository: "octo-org/api", reason: "nope" }] }],
  ["a requested name missing from both lists", { refused: [] }],
  ["a name in both lists", { allowed: ["octo-org/lib", "octo-org/api"] }],
  ["a token with no allowed repository", { allowed: [], refused: [{ repository: "octo-org/lib", reason: "not_allowed" }, { repository: "octo-org/api", reason: "not_allowed" }] }],
  ["allowed repositories without a token", { token: null, expires_at: null }],
  ["a token with whitespace", { token: "ghs_a b" }],
  ["no expires_at with a token", { expires_at: null }],
] as const) {
  test(`a 200 response with ${name} is invalid_response`, async () => {
    const h = harness({ worker: () => ok(body) });
    assert.equal(await runRelatedToken(baseEnv, h.deps), 1);
    assert.deepEqual(h.log.filter((l) => !l.startsWith("::add-mask::")), [errorLine("invalid_response")]);
    assert.deepEqual(h.outputs, []);
  });
}

test("Worker errors are reported with their status, unknown or exchange-only codes as unexpected_response", async () => {
  for (const [code, status, expected] of [
    ["too_many_repositories", 400, "too_many_repositories"],
    ["fork_pull_request", 403, "fork_pull_request"],
    ["replayed_token", 409, "replayed_token"],
    ["not_installed", 403, "not_installed"],
    ["pull_requests_permission_required", 400, "unexpected_response"],
    ["permission_not_allowed", 403, "unexpected_response"],
    ["hook_failed", 500, "unexpected_response"],
  ] as const) {
    const h = harness({ worker: () => Response.json({ error: code, message: "remote text that must not be printed" }, { status }) });
    assert.equal(await runRelatedToken(baseEnv, h.deps), 1, code);
    assert.deepEqual(h.log.filter((l) => !l.startsWith("::add-mask::")), [errorLine(expected, status)], code);
    assert.ok(!h.log.join("\n").includes("remote text"));
  }
});

test("rate_limited and github_error retry once with a fresh OIDC token", async () => {
  const limited = harness({ worker: (_call, attempt) => attempt === 1
    ? Response.json({ error: "rate_limited", message: "x" }, { status: 429, headers: { "Retry-After": "7" } }) : ok() });
  assert.equal(await runRelatedToken(baseEnv, limited.deps), 0);
  assert.deepEqual(limited.sleeps, [7000]);
  const exchanges = limited.calls.filter((c) => c.method === "POST");
  assert.deepEqual(exchanges.map((c) => c.headers.authorization), [`Bearer ${OIDC_VALUE}-1`, `Bearer ${OIDC_VALUE}-2`]);
  const failing = harness({ worker: () => Response.json({ error: "github_error", message: "x" }, { status: 502 }) });
  assert.equal(await runRelatedToken(baseEnv, failing.deps), 1);
  assert.deepEqual(failing.sleeps, [5000]);
  assert.equal(failing.calls.filter((c) => c.method === "POST").length, 2);
});

test("a thrown Worker request is worker_unreachable", async () => {
  const h = harness({ worker: () => { throw new Error("offline"); } });
  assert.equal(await runRelatedToken(baseEnv, h.deps), 1);
  assert.deepEqual(h.log.filter((l) => !l.startsWith("::add-mask::")), [errorLine("worker_unreachable")]);
});

test("private_to_public is a known refusal and gets the decided notice", async () => {
  const h = harness({ worker: () => ok({ token: null, expires_at: null, allowed: [], refused: [
    { repository: "octo-org/lib", reason: "private_to_public" }, { repository: "octo-org/api", reason: "not_allowed" }] }) });
  assert.equal(await runRelatedToken(baseEnv, h.deps), 0);
  assert.ok(h.log.includes("::notice title=Code Hawk related::octo-org/lib refused (private_to_public): A private repository cannot share context with a public one."));
  assert.deepEqual(h.outputs, [["token", ""], ["allowed", ""], ["refused", "octo-org/lib,octo-org/api"]]);
});

test("a custom related Worker without an audience fails before any request", async () => {
  const h = harness();
  assert.equal(await runRelatedToken({ ...baseEnv, CODEHAWK_WORKER_URL: "https://worker.example.test" }, h.deps), 1);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.log, [errorLine("audience_required")]);
});
