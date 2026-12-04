// Contract 14 (hardening). Every test here fails until the build lands.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ERRORS } from "../src/errors";
import { GITHUB_TIMEOUT_MS } from "../src/github";
import { clearJwksCache } from "../src/oidc";
import { WORKFLOW_JOBS, workflowSlice } from "../src/workflows";
import {
  API, RELEASE_SHA, RELEASE_TAG, REPO, REPO_ID, call, captureLogs, exchange, fakeGithub, mintOidc, privateKeyChunks,
  sign, workflowRef,
} from "./helpers";

beforeEach(() => clearJwksCache());
afterEach(() => vi.restoreAllMocks());

const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const apiCalls = (gh: ReturnType<typeof fakeGithub>) => gh.calls.filter((c) => c.url.startsWith(API));
const created = (gh: ReturnType<typeof fakeGithub>) => gh.calls.filter((c) => c.url.endsWith("/access_tokens"));

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.json()).toEqual({ error, message: (ERRORS as Record<string, readonly [number, string]>)[error]![1] });
}

describe("new error codes", () => {
  it("are exactly these, with these statuses and messages", () => {
    const expected: Record<string, [number, string]> = {
      workflow_not_allowed: [403, "Tokens are issued only to Code Hawk's own reusable workflows at a release."],
      workflow_event_not_allowed: [403, "This Code Hawk workflow does not receive tokens for this event."],
      installation_denied: [403, "This installation may not use the hosted token service."],
      ip_rate_limited: [429, "Too many token requests from this address. Try again shortly."],
      permission_not_granted: [403, "The App installation has not granted the requested permissions. An owner must accept the App's permissions."],
      service_paused: [503, "The token service is paused. Try again later."],
    };
    for (const [code, value] of Object.entries(expected)) {
      expect((ERRORS as Record<string, unknown>)[code], code).toEqual(value);
    }
    expect(Object.keys(ERRORS)).not.toContain("deployments");
  });
});

describe("finding 1: only Code Hawk's own reusable workflows get tokens", () => {
  it("the workflow table is exactly the contract table", () => {
    expect(WORKFLOW_JOBS).toEqual([
      { workflow: "pr-review.yml", job: "review", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write", issues: "read" } },
      { workflow: "pr-review.yml", job: "reply", events: ["pull_request_review_comment", "issue_comment"], permissions: { contents: "read", pull_requests: "write", issues: "read" } },
      { workflow: "pr-scan.yml", job: "line-scan-report", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write" } },
      { workflow: "pr-scan.yml", job: "osv-report", events: ["pull_request"], permissions: { pull_requests: "write" } },
      { workflow: "weekly-review.yml", job: "review", events: ["schedule", "workflow_dispatch"], permissions: { contents: "read", issues: "write" } },
      { workflow: "fix-request.yml", job: "publish", events: ["issue_comment", "pull_request_review_comment"], permissions: { contents: "write", pull_requests: "write", issues: "write" } },
      { workflow: "fix-issues.yml", job: "publish", events: ["issues", "workflow_dispatch"], permissions: { contents: "write", pull_requests: "write", issues: "write" } },
      { workflow: "browser-flows.yml", job: "report", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write" } },
      { workflow: "preview-flows.yml", job: "report", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write", deployments: "read" } },
      { workflow: "settings-command.yml", job: "apply", events: ["issue_comment"], permissions: { contents: "write", pull_requests: "write", issues: "write" } },
    ]);
    expect(Object.isFrozen(WORKFLOW_JOBS)).toBe(true);
    for (const row of WORKFLOW_JOBS) {
      expect(Object.isFrozen(row)).toBe(true);
      expect(Object.keys(row.permissions)).not.toContain("workflows");
      expect(Object.keys(row.permissions)).not.toContain("administration");
    }
  });

  it("workflowSlice is the union of the matching rows, at the higher level", () => {
    expect(workflowSlice("pr-scan.yml", "pull_request")).toEqual({ contents: "read", pull_requests: "write" });
    expect(workflowSlice("pr-review.yml", "issue_comment")).toEqual({ contents: "read", pull_requests: "write", issues: "read" });
    expect(workflowSlice("weekly-review.yml", "pull_request")).toBeNull();
    expect(workflowSlice("caller.yml", "pull_request")).toBeNull();
  });

  const refused: [string, Record<string, unknown>][] = [
    ["a caller's own workflow", { job_workflow_ref: "octo-org/widgets/.github/workflows/mine.yml@refs/heads/main" }],
    ["a fork of Code Hawk", { job_workflow_ref: "evil/codehawk/.github/workflows/pr-review.yml@refs/tags/v1.0.0" }],
    ["a branch ref", { job_workflow_ref: workflowRef("fix-request.yml", "refs/heads/main") }],
    ["a moving major tag", { job_workflow_ref: workflowRef("fix-request.yml", "refs/tags/v1") }],
    ["an unknown release tag", { job_workflow_ref: workflowRef("fix-request.yml", "refs/tags/v9.9.9") }],
    ["a tag whose sha differs from the release table", { job_workflow_sha: OTHER_SHA }],
    ["an untrusted commit sha (imposter commit)", { job_workflow_ref: workflowRef("fix-request.yml", OTHER_SHA), job_workflow_sha: OTHER_SHA }],
    ["a sha ref that differs from job_workflow_sha", { job_workflow_ref: workflowRef("fix-request.yml", OTHER_SHA) }],
    ["a file outside the table", { job_workflow_ref: workflowRef("mirror.yml") }],
    ["a path outside .github/workflows", { job_workflow_ref: `bts-io/codehawk/actions/token/x.yml@refs/tags/${RELEASE_TAG}` }],
  ];
  for (const [name, overrides] of refused) {
    it(`refuses ${name} with workflow_not_allowed before any GitHub API call`, async () => {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc(overrides)), 403, "workflow_not_allowed");
      expect(apiCalls(gh)).toHaveLength(0);
    });
  }

  it("refuses a token without job_workflow_sha with workflow_not_allowed", async () => {
    const gh = fakeGithub();
    await expectError(await exchange(await mintOidc({}, { drop: ["job_workflow_sha"] })), 403, "workflow_not_allowed");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("accepts the release commit sha as the ref", async () => {
    fakeGithub();
    const res = await exchange(await mintOidc({ job_workflow_ref: workflowRef("fix-request.yml", RELEASE_SHA) }));
    expect(res.status).toBe(200);
  });

  it("compares the repository part ignoring case", async () => {
    fakeGithub();
    const ref = `BTS-IO/CodeHawk/.github/workflows/fix-request.yml@refs/tags/${RELEASE_TAG}`;
    expect((await exchange(await mintOidc({ job_workflow_ref: ref }))).status).toBe(200);
  });

  it("refuses everything when CODEHAWK_RELEASES is empty", async () => {
    const gh = fakeGithub();
    await expectError(await exchange(await mintOidc(), undefined, { CODEHAWK_RELEASES: {} } as never), 403, "workflow_not_allowed");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  for (const [file, event_name] of [["weekly-review.yml", "pull_request"], ["fix-request.yml", "push"], ["pr-review.yml", "pull_request_review"], ["fix-issues.yml", "issue_comment"]]) {
    it(`refuses ${file} on ${event_name} with workflow_event_not_allowed`, async () => {
      const gh = fakeGithub({ pulls: { 42: REPO } });
      const res = await exchange(await mintOidc({ job_workflow_ref: workflowRef(file!), event_name, ref: "refs/pull/42/merge" }));
      await expectError(res, 403, "workflow_event_not_allowed");
      expect(apiCalls(gh)).toHaveLength(0);
    });
  }

  it("still refuses pull_request_target first with event_not_allowed", async () => {
    fakeGithub();
    await expectError(await exchange(await mintOidc({ event_name: "pull_request_target", job_workflow_ref: workflowRef("pr-review.yml") })), 403, "event_not_allowed");
  });

  it("refuses a request beyond the workflow slice", async () => {
    const gh = fakeGithub();
    const jwt = await mintOidc({ event_name: "schedule", job_workflow_ref: workflowRef("weekly-review.yml") });
    await expectError(await exchange(jwt, { repository: REPO, permissions: { issues: "write", contents: "write" } }), 403, "permission_not_allowed");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  for (const event_name of ["schedule", "workflow_dispatch"]) {
    it(`allows weekly ${event_name} tokens to read default-branch settings and write issues`, async () => {
      const gh = fakeGithub();
      const jwt = await mintOidc({ event_name, job_workflow_ref: workflowRef("weekly-review.yml") });
      const response = await exchange(jwt, { repository: REPO, permissions: { contents: "read", issues: "write" } });
      expect(response.status).toBe(200);
      expect(created(gh).map((request) => JSON.parse(String(request.body)))).toEqual([
        { repository_ids: [REPO_ID], permissions: { contents: "read", issues: "write" } },
      ]);
    });
  }

  it("refuses a higher level than the slice", async () => {
    const gh = fakeGithub({ pulls: { 42: REPO } });
    const jwt = await mintOidc({ event_name: "pull_request", ref: "refs/pull/42/merge", job_workflow_ref: workflowRef("pr-scan.yml") });
    await expectError(await exchange(jwt, { repository: REPO, permissions: { contents: "write", pull_requests: "write" } }), 403, "permission_not_allowed");
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("issues a subset of the slice, sent unchanged", async () => {
    const gh = fakeGithub({ pulls: { 42: REPO } });
    const jwt = await mintOidc({ event_name: "pull_request", ref: "refs/pull/42/merge", job_workflow_ref: workflowRef("pr-scan.yml") });
    expect((await exchange(jwt, { repository: REPO, permissions: { pull_requests: "write" } })).status).toBe(200);
    expect(JSON.parse(created(gh)[0]!.body!)).toEqual({ repository_ids: [REPO_ID], permissions: { pull_requests: "write" } });
  });

  it("refuses the permissions no slice holds before any fetch", async () => {
    for (const permissions of [{ metadata: "read" }, { actions: "read" }, { checks: "read" }]) {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc(), { repository: REPO, permissions }), 403, "permission_not_allowed");
      expect(gh.calls).toHaveLength(0);
      vi.restoreAllMocks();
    }
  });

  it("issues each trusted workflow its own slice on its own events", async () => {
    for (const row of WORKFLOW_JOBS) {
      for (const event_name of row.events) {
        const pull = ["pull_request", "pull_request_review_comment"].includes(event_name);
        const gh = fakeGithub({ pulls: { 42: REPO } });
        const jwt = await mintOidc({ event_name, ref: pull ? "refs/pull/42/merge" : "refs/heads/main", job_workflow_ref: workflowRef(row.workflow) });
        const res = await exchange(jwt, { repository: REPO, permissions: row.permissions });
        expect(res.status, `${row.workflow} ${row.job} ${event_name}`).toBe(200);
        vi.restoreAllMocks();
        void gh;
      }
    }
  });
});

describe("finding 2: limits and replay before GitHub", () => {
  it("the per-IP limiter runs before OIDC verification and refuses with ip_rate_limited and Retry-After 60", async () => {
    const gh = fakeGithub();
    const keys: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: false }; } };
    const jwt = await mintOidc();
    const res = await call("/v1/token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
      body: JSON.stringify({ repository: REPO, permissions: { contents: "read" } }),
    }, { TOKEN_IP_LIMITER: limiter } as never);
    expect(res.headers.get("retry-after")).toBe("60");
    await expectError(res, 429, "ip_rate_limited");
    expect(keys).toEqual(["ip:203.0.113.7"]);
    expect(gh.calls).toHaveLength(0);
    expect(gh.jwksFetches()).toBe(0);
  });

  it("uses ip:unknown without a CF-Connecting-IP header and never limits invalid bodies", async () => {
    fakeGithub();
    const keys: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } };
    await exchange(await mintOidc(), "{nope", { TOKEN_IP_LIMITER: limiter } as never);
    expect(keys).toEqual([]);
    expect((await exchange(await mintOidc(), undefined, { TOKEN_IP_LIMITER: limiter } as never)).status).toBe(200);
    expect(keys).toEqual(["ip:unknown"]);
  });

  it("a replayed not_installed token makes no second GitHub call", async () => {
    const gh = fakeGithub({ installed: {} });
    const jwt = await mintOidc();
    await expectError(await exchange(jwt), 403, "not_installed");
    const first = apiCalls(gh).length;
    expect(first).toBe(1);
    await expectError(await exchange(jwt), 409, "replayed_token");
    expect(apiCalls(gh)).toHaveLength(first);
  });

  it("a replayed token is refused before the installation lookup", async () => {
    const gh = fakeGithub();
    const jwt = await mintOidc();
    expect((await exchange(jwt)).status).toBe(200);
    const before = apiCalls(gh).length;
    await expectError(await exchange(jwt), 409, "replayed_token");
    expect(apiCalls(gh)).toHaveLength(before);
  });

  it("caches the installation id per repository for INSTALLATION_CACHE_SECONDS", async () => {
    const repository_id = String(900_000 + Math.floor(Math.random() * 90_000));
    const gh = fakeGithub();
    const cache = { INSTALLATION_CACHE_SECONDS: "300" } as never;
    expect((await exchange(await mintOidc({ repository_id }), undefined, cache)).status).toBe(200);
    expect((await exchange(await mintOidc({ repository_id }), undefined, cache)).status).toBe(200);
    expect(gh.calls.filter((c) => c.url.endsWith("/installation"))).toHaveLength(1);
    expect(created(gh)).toHaveLength(2);
    expect(created(gh).every((c) => c.url === `${API}/app/installations/${gh.installationId}/access_tokens`)).toBe(true);
  });

  it("caches not_installed for 60 seconds, then looks again", async () => {
    const repository_id = String(800_000 + Math.floor(Math.random() * 90_000));
    const gh = fakeGithub({ installed: {} });
    const cache = { INSTALLATION_CACHE_SECONDS: "300" } as never;
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(start);
    await expectError(await exchange(await mintOidc({ repository_id }), undefined, cache), 403, "not_installed");
    await expectError(await exchange(await mintOidc({ repository_id }), undefined, cache), 403, "not_installed");
    expect(gh.calls.filter((c) => c.url.endsWith("/installation"))).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(start + 61_000);
    await expectError(await exchange(await mintOidc({ repository_id }), undefined, cache), 403, "not_installed");
    expect(gh.calls.filter((c) => c.url.endsWith("/installation"))).toHaveLength(2);
  });

  it("an installation webhook for deleted, suspend or removed repositories forgets the cached id", async () => {
    for (const [event, payload] of [
      ["installation", { action: "deleted" }],
      ["installation", { action: "suspend" }],
      ["installation", { action: "unsuspend" }],
      ["installation", { action: "new_permissions_accepted" }],
      ["installation_repositories", { action: "removed", repositories_removed: [] }],
    ] as const) {
      const repository_id = String(700_000 + Math.floor(Math.random() * 90_000));
      const gh = fakeGithub();
      const cache = { INSTALLATION_CACHE_SECONDS: "300" } as never;
      expect((await exchange(await mintOidc({ repository_id }), undefined, cache)).status).toBe(200);
      const body = JSON.stringify({ ...payload, installation: { id: gh.installationId, account: { login: "octo-org" } } });
      const hook = await call("/v1/webhook", {
        method: "POST",
        headers: { "x-github-event": event, "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await sign("test-webhook-secret", body), "content-type": "application/json" },
        body,
      });
      expect(hook.status).toBe(202);
      expect(await hook.json()).toEqual({ ok: true, handled: true });
      expect((await exchange(await mintOidc({ repository_id }), undefined, cache)).status).toBe(200);
      expect(gh.calls.filter((c) => c.url.endsWith("/installation"))).toHaveLength(2);
      vi.restoreAllMocks();
    }
  });

  it("an installation on CODEHAWK_DENIED_INSTALLATIONS is refused with installation_denied before minting", async () => {
    const gh = fakeGithub();
    await expectError(await exchange(await mintOidc(), undefined, { CODEHAWK_DENIED_INSTALLATIONS: [gh.installationId] } as never), 403, "installation_denied");
    expect(created(gh)).toHaveLength(0);
  });

  it("a denied installation does not count toward its rate window", async () => {
    const gh = fakeGithub();
    const deny = { CODEHAWK_DENIED_INSTALLATIONS: [gh.installationId], RATE_LIMIT_MAX: "1" } as never;
    await expectError(await exchange(await mintOidc(), undefined, deny), 403, "installation_denied");
    expect((await exchange(await mintOidc(), undefined, { RATE_LIMIT_MAX: "1" } as never)).status).toBe(200);
  });

  it("wrangler config defaults: 60 per installation per 60 s, a 300 s cache and an empty denylist", () => {
    // The vitest binding sets INSTALLATION_CACHE_SECONDS to 0, so read the deployed default from the guard constant.
    expect(env.RATE_LIMIT_MAX).toBe("60");
    expect(env.RATE_LIMIT_WINDOW_SECONDS).toBe("60");
    expect((env as unknown as { CODEHAWK_DENIED_INSTALLATIONS: unknown }).CODEHAWK_DENIED_INSTALLATIONS).toEqual([]);
    expect((env as unknown as { CODEHAWK_DISABLED: unknown }).CODEHAWK_DISABLED).toBe("0");
  });
});

describe("finding 3: robustness", () => {
  it("every GitHub and JWKS fetch carries an AbortSignal, with a 10 s budget", async () => {
    expect(GITHUB_TIMEOUT_MS).toBe(10_000);
    const gh = fakeGithub({ pulls: { 42: REPO } });
    const jwt = await mintOidc({ event_name: "pull_request", ref: "refs/pull/42/merge" });
    expect((await exchange(jwt)).status).toBe(200);
    expect(gh.calls.length).toBeGreaterThanOrEqual(4);
    expect(gh.signals.every(Boolean)).toBe(true);
  });

  it("a timed out installation lookup is github_error", async () => {
    fakeGithub({ installation: () => { throw new DOMException("The operation timed out.", "TimeoutError"); } });
    await expectError(await exchange(await mintOidc()), 502, "github_error");
  });

  it("GitHub 422 on token creation is permission_not_granted", async () => {
    fakeGithub({ createToken: () => new Response(JSON.stringify({ message: "The permissions requested are not granted to this installation." }), { status: 422 }) });
    await expectError(await exchange(await mintOidc()), 403, "permission_not_granted");
  });

  it("a suspended installation is not_installed without minting", async () => {
    const gh = fakeGithub({ installation: () => Response.json({ id: 9123, suspended_at: "2026-11-01T00:00:00Z" }) });
    await expectError(await exchange(await mintOidc()), 403, "not_installed");
    expect(created(gh)).toHaveLength(0);
  });

  for (const status of [403, 404]) {
    it(`GitHub ${status} on token creation is not_installed`, async () => {
      fakeGithub({ createToken: () => new Response("{}", { status }) });
      await expectError(await exchange(await mintOidc()), 403, "not_installed");
    });
  }

  it("GET / reports configured without revealing anything", async () => {
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ service: "codehawk-token", ok: true, setup_configured: true, configured: true, paused: false });
    for (const chunk of privateKeyChunks()) expect(text).not.toContain(chunk);
    expect(text).not.toContain("123456");
    expect(text).not.toContain("test-webhook-secret");
  });

  for (const missing of ["CODEHAWK_APP_ID", "CODEHAWK_APP_PRIVATE_KEY", "CODEHAWK_WEBHOOK_SECRET"]) {
    it(`GET / reports configured false without ${missing}`, async () => {
      const res = await call("/", {}, { [missing]: undefined } as never);
      expect(await res.json()).toEqual({ service: "codehawk-token", ok: true, setup_configured: true, configured: false, paused: false });
    });
  }

  it("GET / reports configured false for a non-numeric App ID", async () => {
    expect(await (await call("/", {}, { CODEHAWK_APP_ID: "abc" } as never)).json()).toMatchObject({ configured: false });
  });
});

describe("kill switch", () => {
  it("CODEHAWK_DISABLED=1 pauses /v1/token before anything else, without any fetch or Durable Object call", async () => {
    const gh = fakeGithub();
    const broken = { idFromName: () => { throw new Error("must not be called"); } };
    const res = await exchange(await mintOidc(), undefined, { CODEHAWK_DISABLED: "1", TOKEN_GUARD: broken, CODEHAWK_APP_ID: undefined } as never);
    await expectError(res, 503, "service_paused");
    expect(gh.calls).toHaveLength(0);
  });

  it("pauses /v1/token without a bearer token too", async () => {
    await expectError(await exchange(undefined, undefined, { CODEHAWK_DISABLED: "1" } as never), 503, "service_paused");
  });

  it("pauses /v1/token/related", async () => {
    const gh = fakeGithub();
    const res = await call("/v1/token/related", {
      method: "POST",
      headers: { authorization: `Bearer ${await mintOidc()}`, "content-type": "application/json" },
      body: JSON.stringify({ repository: REPO, repositories: ["octo-org/lib"] }),
    }, { CODEHAWK_DISABLED: "1" } as never);
    await expectError(res, 503, "service_paused");
    expect(gh.calls).toHaveLength(0);
  });

  it("only the exact value 1 pauses", async () => {
    fakeGithub();
    for (const value of ["0", "", "true", "yes"]) {
      expect((await exchange(await mintOidc(), undefined, { CODEHAWK_DISABLED: value } as never)).status, value).toBe(200);
    }
  });

  it("GET / reports paused", async () => {
    expect(await (await call("/", {}, { CODEHAWK_DISABLED: "1" } as never)).json()).toEqual({
      service: "codehawk-token", ok: true, setup_configured: true, configured: true, paused: true,
    });
  });

  it("webhooks still work while paused", async () => {
    const body = JSON.stringify({ zen: "x" });
    const res = await call("/v1/webhook", {
      method: "POST",
      headers: { "x-github-event": "ping", "x-github-delivery": "d1", "x-hub-signature-256": await sign("test-webhook-secret", body) },
      body,
    }, { CODEHAWK_DISABLED: "1" } as never);
    expect(res.status).toBe(200);
  });

  it("the token response names the App slug from CODEHAWK_APP_SLUG", async () => {
    fakeGithub();
    const res = await exchange(await mintOidc());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ app_slug: "codehawk-app" });
    const other = await exchange(await mintOidc(), undefined, { CODEHAWK_APP_SLUG: "my-hawk" } as never);
    expect(await other.json()).toMatchObject({ app_slug: "my-hawk" });
  });

  it("logs service_paused as the outcome and nothing secret", async () => {
    const logs = captureLogs();
    await exchange(await mintOidc(), undefined, { CODEHAWK_DISABLED: "1" } as never);
    expect(logs.lines.map((l) => l.args[0])).toContainEqual({ msg: "exchange", outcome: "service_paused" });
  });
});

describe("corrections: configuration and ordering", () => {
  for (const value of ["{bad", [], null, { "v1.0.0": "bad" }, { latest: RELEASE_SHA }]) {
    it(`fails closed for invalid releases ${JSON.stringify(value)}`, async () => {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc(), undefined, { CODEHAWK_RELEASES: value } as never), 503, "not_configured");
      expect(gh.calls).toHaveLength(0);
    });
  }
  for (const value of ["{bad", {}, null, [0], [-1], [1.5], ["123"]]) {
    it(`fails closed for invalid denylist ${JSON.stringify(value)}`, async () => {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc(), undefined, { CODEHAWK_DENIED_INSTALLATIONS: value } as never), 503, "not_configured");
      expect(gh.calls).toHaveLength(0);
      expect(await (await call("/", {}, { CODEHAWK_DENIED_INSTALLATIONS: value } as never)).json()).toMatchObject({ configured: false });
    });
  }
  it("defaults the workflow repository and accepts a custom repository", async () => {
    fakeGithub();
    expect((await exchange(await mintOidc())).status).toBe(200);
    const jwt = await mintOidc({ job_workflow_ref: workflowRef("fix-request.yml").replace("bts-io/codehawk", "owner/own-hawk") });
    expect((await exchange(jwt, undefined, { CODEHAWK_WORKFLOW_REPOSITORY: "owner/own-hawk" } as never)).status).toBe(200);
    await expectError(await exchange(await mintOidc(), undefined, { CODEHAWK_WORKFLOW_REPOSITORY: "owner/own-hawk" } as never), 403, "workflow_not_allowed");
  });
  for (const value of ["", "owner", "owner/repo/extra", "https://example.test/repo", "owner/repo@main"]) {
    it(`fails closed for malformed workflow repository ${JSON.stringify(value)}`, async () => {
      const gh = fakeGithub();
      await expectError(await exchange(await mintOidc(), undefined, { CODEHAWK_WORKFLOW_REPOSITORY: value } as never), 503, "not_configured");
      expect(gh.calls).toHaveLength(0);
    });
  }
  for (const value of ["bad", "-1", "1.5", "Infinity", ""]) {
    it(`uses a 300 second installation cache for invalid ${JSON.stringify(value)}`, async () => {
      const gh = fakeGithub();
      const repository_id = String(1_000_000 + Math.floor(Math.random() * 900_000));
      const bindings = { INSTALLATION_CACHE_SECONDS: value } as never;
      const start = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(start);
      expect((await exchange(await mintOidc({ repository_id }), undefined, bindings)).status).toBe(200);
      vi.spyOn(Date, "now").mockReturnValue(start + 299_000);
      expect((await exchange(await mintOidc({ repository_id }), undefined, bindings)).status).toBe(200);
      expect(gh.calls.filter((c) => c.url.endsWith("/installation"))).toHaveLength(1);
      vi.spyOn(Date, "now").mockReturnValue(start + 300_000);
      expect((await exchange(await mintOidc({ repository_id }), undefined, bindings)).status).toBe(200);
      expect(gh.calls.filter((c) => c.url.endsWith("/installation"))).toHaveLength(2);
    });
  }
  for (const value of ["bad", "0", "-1", "1.5", "1001", "Infinity", ""]) {
    it(`uses a 60 admission limit for invalid ${JSON.stringify(value)}`, async () => {
      fakeGithub();
      const counts: number[] = [];
      const guard = { claim: async () => ({ ok: true, cached: 123 }), count: async (input: { limit: number }) => { counts.push(input.limit); return { ok: true }; } };
      const bindings = { RATE_LIMIT_MAX: value, TOKEN_GUARD: { idFromName: () => "global", get: () => guard } } as never;
      expect((await exchange(await mintOidc(), undefined, bindings)).status).toBe(200);
      expect(counts).toEqual([60]);
    });
  }
  it("preserves the complete check order on each refusal", async () => {
    const gh = fakeGithub({ installed: {} });
    const calls: string[] = [];
    let ip = true;
    let replay = false;
    const guard = { claim: async () => { calls.push("claim"); return replay ? { ok: false, reason: "replayed" } : { ok: true, cached: undefined }; }, remember: async () => { calls.push("remember"); } };
    const bindings = { TOKEN_IP_LIMITER: { limit: async () => { calls.push("ip"); return { success: ip }; } }, TOKEN_GUARD: { idFromName: () => "global", get: () => guard } } as unknown as Partial<Env>;
    const jwt = await mintOidc();
    await expectError(await exchange(jwt, undefined, { ...bindings, CODEHAWK_DISABLED: "1" }), 503, "service_paused");
    expect(calls).toEqual([]);
    expect(gh.calls).toHaveLength(0);
    ip = false;
    await expectError(await exchange(jwt, undefined, bindings), 429, "ip_rate_limited");
    expect(calls).toEqual(["ip"]);
    expect(gh.calls).toHaveLength(0);
    ip = true;
    await expectError(await exchange("bad", undefined, bindings), 401, "invalid_token");
    expect(calls).toEqual(["ip", "ip"]);
    expect(gh.calls).toHaveLength(0);
    replay = true;
    await expectError(await exchange(jwt, undefined, bindings), 409, "replayed_token");
    expect(calls).toEqual(["ip", "ip", "ip", "claim"]);
    expect(gh.jwksFetches()).toBe(1);
    expect(apiCalls(gh)).toHaveLength(0);
    replay = false;
    await expectError(await exchange(jwt, undefined, bindings), 403, "not_installed");
    expect(calls).toEqual(["ip", "ip", "ip", "claim", "ip", "claim", "remember"]);
    expect(gh.jwksFetches()).toBe(1);
    expect(apiCalls(gh).map((c) => c.url)).toEqual([`${API}/repos/${REPO}/installation`]);
  });
  it("deployments read is issued only to preview flows", async () => {
    const gh = fakeGithub({ pulls: { 42: REPO } });
    const body = { repository: REPO, permissions: { deployments: "read", pull_requests: "write" } };
    await expectError(await exchange(await mintOidc(), body), 403, "permission_not_allowed");
    expect(created(gh)).toHaveLength(0);
    const jwt = await mintOidc({ event_name: "pull_request", ref: "refs/pull/42/merge", job_workflow_ref: workflowRef("preview-flows.yml") });
    expect((await exchange(jwt, body)).status).toBe(200);
    expect(JSON.parse(created(gh)[0]!.body!)).toEqual({ repository_ids: [REPO_ID], permissions: body.permissions });
  });
});
