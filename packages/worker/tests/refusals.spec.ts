import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/oidc";
import { REQUESTED_PERMISSIONS, API, b64url, captureLogs, exchange, fakeGithub, KID, mintOidc, nowSeconds, publicJwk, REPO, rogueKey } from "./helpers";

beforeEach(() => clearJwksCache());
afterEach(() => vi.restoreAllMocks());

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const body = (await res.json()) as { error: string; message: string };
  expect(body.error).toBe(error);
  const messages: Record<string, string> = {
    missing_token: "Send the GitHub Actions OIDC token as a Bearer token.",
    invalid_token: "The OIDC token is not valid.",
    token_expired: "The OIDC token has expired.",
    token_not_yet_valid: "The OIDC token is not valid yet.",
    invalid_claims: "The OIDC token is missing claims Code Hawk needs.",
    invalid_request: "The request body is not valid.",
    payload_too_large: "The request body is too large.",
    repository_mismatch: "A token is only issued for the repository the workflow runs in.",
    event_not_allowed: "Tokens are not issued to pull_request_target workflows.",
    fork_pull_request: "Tokens are not issued to pull requests from forks.",
    not_installed: "The Code Hawk App is not installed on this repository.",
    replayed_token: "This OIDC token has already been used.",
    rate_limited: "Too many token requests for this installation. Try again shortly.",
    github_error: "GitHub did not issue a token. Try again shortly.",
    not_configured: "The token service is not configured.",
    invalid_signature: "Webhook signature does not match.",
    hook_failed: "The webhook could not be processed.",
    not_found: "Not found.",
    permission_not_allowed: "Requested permission is not allowed.",
    permissions_required: "Request a permissions object.",
  };
  expect(body.message).toBe(messages[error]);
  expect(Object.keys(body).sort()).toEqual(["error", "message"]);
}

const apiCalls = (gh: ReturnType<typeof fakeGithub>) => gh.calls.filter((c) => c.url.startsWith(API));
const created = (gh: ReturnType<typeof fakeGithub>) => apiCalls(gh).filter((c) => c.url.endsWith("/access_tokens"));

describe("token shape and signature", () => {
  it("no Authorization header is missing_token", async () => {
    const gh = fakeGithub();
    await expectError(await exchange(undefined), 401, "missing_token");
    expect(gh.calls).toHaveLength(0);
  });

  it("a non-Bearer Authorization header is missing_token", async () => {
    fakeGithub();
    const { call } = await import("./helpers");
    const res = await call("/v1/token", {
      method: "POST",
      headers: { authorization: `Basic ${btoa("a:b")}`, "content-type": "application/json" },
      body: JSON.stringify({ repository: REPO, permissions: REQUESTED_PERMISSIONS }),
    });
    await expectError(res, 401, "missing_token");
  });

  it("a malformed token is invalid_token", async () => {
    const gh = fakeGithub();
    await expectError(await exchange("not.a.jwt.at.all"), 401, "invalid_token");
    await expectError(await exchange("abc"), 401, "invalid_token");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("alg none is invalid_token", async () => {
    const gh = fakeGithub();
    const jwt = await mintOidc();
    const [, payload] = jwt.split(".");
    const none = `${b64url(JSON.stringify({ alg: "none", typ: "JWT", kid: KID }))}.${payload}.`;
    await expectError(await exchange(none), 401, "invalid_token");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("a header alg other than RS256 is invalid_token even with a valid RSA signature", async () => {
    fakeGithub();
    await expectError(await exchange(await mintOidc({}, { header: { alg: "RS512" } })), 401, "invalid_token");
  });

  it("a signature by a key not in the JWKS is invalid_token", async () => {
    const gh = fakeGithub();
    await expectError(await exchange(await mintOidc({}, { key: rogueKey.privateKey })), 401, "invalid_token");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("an unknown kid is invalid_token and the fresh JWKS is not refetched", async () => {
    const gh = fakeGithub();
    await expectError(await exchange(await mintOidc({}, { kid: "other-kid" })), 401, "invalid_token");
    expect(gh.jwksFetches()).toBe(1);
  });

  it("a tampered payload is invalid_token", async () => {
    fakeGithub();
    const jwt = await mintOidc();
    const [h, , s] = jwt.split(".");
    const forged = b64url(JSON.stringify({ ...JSON.parse(atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))), repository: "evil/repo" }));
    await expectError(await exchange(`${h}.${forged}.${s}`, { repository: "evil/repo", permissions: REQUESTED_PERMISSIONS }), 401, "invalid_token");
  });

  it("a wrong issuer is invalid_token", async () => {
    fakeGithub();
    await expectError(await exchange(await mintOidc({ iss: "https://evil.example" })), 401, "invalid_token");
  });

  it("a wrong audience is invalid_token", async () => {
    fakeGithub();
    await expectError(await exchange(await mintOidc({ aud: "https://github.com/octo-org" })), 401, "invalid_token");
    await expectError(await exchange(await mintOidc({ aud: ["codehawk", "other"] })), 401, "invalid_token");
  });

  it("an expired token is token_expired", async () => {
    const gh = fakeGithub();
    const now = nowSeconds();
    await expectError(
      await exchange(await mintOidc({ iat: now - 900, nbf: now - 900, exp: now - 120 })),
      401,
      "token_expired",
    );
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("a token inside the 60 second leeway after exp is still accepted", async () => {
    fakeGithub();
    const now = nowSeconds();
    const res = await exchange(await mintOidc({ iat: now - 400, nbf: now - 400, exp: now - 30 }));
    expect(res.status).toBe(200);
  });

  it("a future nbf is token_not_yet_valid", async () => {
    fakeGithub();
    const now = nowSeconds();
    await expectError(
      await exchange(await mintOidc({ nbf: now + 300, iat: now, exp: now + 900 })),
      401,
      "token_not_yet_valid",
    );
  });

  it("a future iat is token_not_yet_valid", async () => {
    fakeGithub();
    const now = nowSeconds();
    await expectError(
      await exchange(await mintOidc({ iat: now + 300, nbf: now, exp: now + 900 })),
      401,
      "token_not_yet_valid",
    );
  });
});

describe("claims", () => {
  for (const claim of ["jti", "repository", "repository_id", "repository_owner", "run_id", "job_workflow_ref", "event_name", "ref", "exp", "nbf", "iat"]) {
    it(`a token without ${claim} is invalid_claims`, async () => {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc({}, { drop: [claim] })), 401, "invalid_claims");
      expect(apiCalls(gh)).toHaveLength(0);
    });
  }

  it("a repository_owner that does not own repository is invalid_claims", async () => {
    fakeGithub();
    await expectError(await exchange(await mintOidc({ repository_owner: "someone-else" })), 401, "invalid_claims");
  });

  it("a non-numeric repository_id is invalid_claims", async () => {
    fakeGithub();
    await expectError(await exchange(await mintOidc({ repository_id: "42x" })), 401, "invalid_claims");
  });

  it("a pull request event whose ref is not refs/pull/<n>/merge or /head is invalid_claims", async () => {
    const gh = fakeGithub();
    await expectError(
      await exchange(await mintOidc({ event_name: "pull_request", ref: "refs/heads/feature" })),
      401,
      "invalid_claims",
    );
    expect(apiCalls(gh)).toHaveLength(0);
  });
});

describe("request and context", () => {
  it("a body that is not a token request is invalid_request", async () => {
    const gh = fakeGithub();
    const jwt = await mintOidc();
    await expectError(await exchange(jwt, "{not json"), 400, "invalid_request");
    await expectError(await exchange(jwt, {}), 400, "invalid_request");
    await expectError(await exchange(jwt, { repository: "no-slash" }), 400, "invalid_request");
    await expectError(await exchange(jwt, { repository: REPO, extra: 1 }), 400, "invalid_request");
    expect(gh.calls).toHaveLength(0);
  });

  it("a body over 16 KiB is payload_too_large", async () => {
    fakeGithub();
    const res = await exchange(await mintOidc(), { repository: REPO, pad: "x".repeat(17 * 1024) });
    await expectError(res, 413, "payload_too_large");
  });

  it("asking for another repository is repository_mismatch, before any GitHub call", async () => {
    const gh = fakeGithub({ installed: { [REPO]: 5001, "octo-org/other": 5001 } });
    await expectError(await exchange(await mintOidc(), { repository: "octo-org/other", permissions: REQUESTED_PERMISSIONS }), 403, "repository_mismatch");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("pull_request_target is event_not_allowed", async () => {
    const gh = fakeGithub();
    await expectError(
      await exchange(await mintOidc({ event_name: "pull_request_target", ref: "refs/heads/main" })),
      403,
      "event_not_allowed",
    );
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("a repository without the App is not_installed and no token is created", async () => {
    const gh = fakeGithub({ installed: {} });
    await expectError(await exchange(await mintOidc()), 403, "not_installed");
    expect(created(gh)).toHaveLength(0);
  });

  for (const event_name of ["pull_request", "pull_request_review_comment"]) {
    it(`a fork ${event_name} is fork_pull_request and the minted token is revoked`, async () => {
      const gh = fakeGithub({ pulls: { 7: "fork-owner/widgets" } });
      const res = await exchange(await mintOidc({ event_name, ref: "refs/pull/7/merge" }));
      await expectError(res, 403, "fork_pull_request");
      expect(gh.revoked()).toBe(1);
    });
  }

  it("a pull request whose head repository was deleted is fork_pull_request", async () => {
    const gh = fakeGithub({ pulls: { 8: null } });
    await expectError(
      await exchange(await mintOidc({ event_name: "pull_request", ref: "refs/pull/8/head" })),
      403,
      "fork_pull_request",
    );
    expect(gh.revoked()).toBe(1);
  });

  it("a pull request GitHub cannot find is github_error and the minted token is revoked", async () => {
    const gh = fakeGithub({ pulls: {} });
    await expectError(
      await exchange(await mintOidc({ event_name: "pull_request", ref: "refs/pull/9/merge" })),
      502,
      "github_error",
    );
    expect(gh.revoked()).toBe(1);
  });

  it("a GitHub failure creating the token is github_error", async () => {
    fakeGithub({ createToken: () => new Response("boom", { status: 500 }) });
    await expectError(await exchange(await mintOidc()), 502, "github_error");
  });

  for (const missing of ["CODEHAWK_APP_ID", "CODEHAWK_APP_PRIVATE_KEY"] as const) {
    it(`without ${missing} the exchange is not_configured`, async () => {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc(), undefined, { [missing]: undefined }), 503, "not_configured");
      expect(gh.calls).toHaveLength(0);
    });
  }

  it("a private key that is not an RSA PEM is not_configured", async () => {
    const gh = fakeGithub();
    await expectError(
      await exchange(await mintOidc(), undefined, { CODEHAWK_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" }),
      503,
      "not_configured",
    );
    expect(apiCalls(gh)).toHaveLength(0);
  });
});


describe("requested permissions", () => {
  for (const [permission, level] of [
    ["workflows", "write"], ["administration", "write"], ["secrets", "read"],
    ["contents", "admin"], ["deployments", "write"], ["actions", "write"],
    ["checks", "write"], ["metadata", "write"],
  ]) {
    it(`refuses ${permission}: ${level} before any fetch`, async () => {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc(), { repository: REPO, permissions: { [permission!]: level } }), 403, "permission_not_allowed");
      expect(gh.calls).toHaveLength(0);
    });
  }

  for (const body of [{ repository: REPO }, { repository: REPO, permissions: {} }]) {
    it(`requires nonempty permissions for ${JSON.stringify(body)}`, async () => {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc(), body), 400, "permissions_required");
      expect(gh.calls).toHaveLength(0);
    });
  }
});

describe("additional contract refusals", () => {
  for (const installation of [
    () => new Response("private upstream body", { status: 500 }),
    () => Response.json({ id: "not-a-number" }),
  ]) {
    it("refuses a failed or malformed installation lookup without minting", async () => {
      const gh = fakeGithub({ installation });
      await expectError(await exchange(await mintOidc()), 502, "github_error");
      expect(created(gh)).toHaveLength(0);
    });
  }

  it("refuses a malformed successful access-token response", async () => {
    fakeGithub({ createToken: () => Response.json({ token: "", expires_at: "later" }, { status: 201 }) });
    await expectError(await exchange(await mintOidc()), 502, "github_error");
  });

  for (const jwks of [
    () => { throw new Error("JWKS fetch failed"); },
    () => new Response("not JSON"),
  ]) {
    it("does not cache a failed JWKS fetch or a non-JSON response", async () => {
      let attempts = 0;
      const gh = fakeGithub({ jwks: () => ++attempts === 1 ? jwks() : Response.json({ keys: [publicJwk] }) });
      await expectError(await exchange(await mintOidc()), 401, "invalid_token");
      expect((await exchange(await mintOidc())).status).toBe(200);
      expect(gh.jwksFetches()).toBe(2);
    });
  }

  it("drops non-RSA keys and RSA keys without a kid", async () => {
    const { kid: _kid, ...noKid } = publicJwk;
    const gh = fakeGithub({ jwks: () => Response.json({ keys: [
      { kty: "EC", kid: "ec-key", crv: "P-256", x: "bad", y: "bad" }, noKid, publicJwk,
    ] }) });
    expect((await exchange(await mintOidc())).status).toBe(200);
    await expectError(await exchange(await mintOidc({}, { kid: "ec-key" })), 401, "invalid_token");
    expect(gh.jwksFetches()).toBe(1);
  });

  it("refetches for an unknown kid only after the cache is older than 60 seconds", async () => {
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(start);
    let attempts = 0;
    const gh = fakeGithub({ jwks: () => Response.json({ keys: [
      ++attempts === 1 ? publicJwk : { ...publicJwk, kid: "rotated-key" },
    ] }) });
    expect((await exchange(await mintOidc())).status).toBe(200);
    vi.mocked(Date.now).mockReturnValue(start + 60_000);
    await expectError(await exchange(await mintOidc({}, { kid: "rotated-key" })), 401, "invalid_token");
    expect(gh.jwksFetches()).toBe(1);
    vi.mocked(Date.now).mockReturnValue(start + 61_000);
    expect((await exchange(await mintOidc({}, { kid: "rotated-key" }))).status).toBe(200);
    expect(gh.jwksFetches()).toBe(2);
  });

  it("refuses a missing header kid before fetching", async () => {
    const gh = fakeGithub();
    await expectError(await exchange(await mintOidc({}, { header: { kid: undefined } })), 401, "invalid_token");
    expect(gh.calls).toHaveLength(0);
  });

  it("refuses an out-of-range pull request number before any API call", async () => {
    const gh = fakeGithub();
    await expectError(await exchange(await mintOidc({ event_name: "pull_request", ref: "refs/pull/10000000000/head" })), 401, "invalid_claims");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("answers unexpected exceptions with a clean onError log and github_error", async () => {
    fakeGithub();
    const logs = captureLogs();
    const broken = { idFromName: () => { throw new Error("unexpected private detail"); } } as unknown as Env["TOKEN_GUARD"];
    await expectError(await exchange(await mintOidc(), undefined, { TOKEN_GUARD: broken }), 502, "github_error");
    expect(logs.lines).toEqual([{ level: "log", args: [{ msg: "exchange", outcome: "error" }] }]);
  });
});
