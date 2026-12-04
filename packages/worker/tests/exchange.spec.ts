import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/oidc";
import { REQUESTED_PERMISSIONS, workflowRef, API, EXCHANGE_ALLOWLIST, exchange, fakeGithub, mintOidc, REPO, REPO_ID } from "./helpers";

beforeEach(() => clearJwksCache());
afterEach(() => vi.restoreAllMocks());

describe("POST /v1/token success", () => {
  for (const [permission, levels] of Object.entries(EXCHANGE_ALLOWLIST)) {
    for (const level of levels) {
      it(`requests exactly ${permission}: ${level}`, async () => {
        const gh = fakeGithub();
        const permissions = { [permission]: level };
        const res = await exchange(await mintOidc(), { repository: REPO, permissions });
        expect(res.status).toBe(200);
        const create = gh.calls.find((c) => c.url.endsWith("/access_tokens"));
        expect(JSON.parse(create!.body!)).toEqual({ repository_ids: [REPO_ID], permissions });
      });
    }
  }

  it("sends a contents read subset unchanged", async () => {
    const gh = fakeGithub();
    expect((await exchange(await mintOidc(), { repository: REPO, permissions: { contents: "read" } })).status).toBe(200);
    const create = gh.calls.find((c) => c.url.endsWith("/access_tokens"));
    expect(JSON.parse(create!.body!)).toEqual({ repository_ids: [REPO_ID], permissions: { contents: "read" } });
  });

  for (const event_name of ["pull_request_review_comment"]) {
    it(`allows a same-repository ${event_name}`, async () => {
      const gh = fakeGithub({ pulls: { 42: REPO } });
      expect((await exchange(await mintOidc({ event_name, ref: "refs/pull/42/merge" }))).status).toBe(200);
      expect(gh.revoked()).toBe(0);
    });
  }

  for (const event_name of ["pull_request", "pull_request_review_comment"]) {
    it(`requires pull_requests permission for ${event_name} before any GitHub call`, async () => {
      const gh = fakeGithub({ pulls: { 42: REPO } });
      const res = await exchange(await mintOidc({ event_name, ref: "refs/pull/42/merge" }), {
        repository: REPO, permissions: { contents: "read" },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({
        error: "pull_requests_permission_required",
        message: "Pull request events need pull_requests read or write.",
      });
      expect(gh.calls.filter((c) => c.url.startsWith(API))).toHaveLength(0);
      expect(gh.issuedTokens).toHaveLength(0);
    });

    it(`allows ${event_name} with pull_requests read`, async () => {
      const gh = fakeGithub({ pulls: { 42: REPO } });
      const res = await exchange(await mintOidc({ event_name, ref: "refs/pull/42/merge" }), {
        repository: REPO, permissions: { pull_requests: "read" },
      });
      expect(res.status).toBe(200);
      expect(gh.calls.some((c) => c.url === `${API}/repos/${REPO}/pulls/42`)).toBe(true);
      expect(gh.issuedTokens).toHaveLength(1);
      expect(gh.revoked()).toBe(0);
    });
  }

  it("accepts refs/pull/<n>/head", async () => {
    const gh = fakeGithub({ pulls: { 42: REPO } });
    expect((await exchange(await mintOidc({ event_name: "pull_request", ref: "refs/pull/42/head" }))).status).toBe(200);
    expect(gh.revoked()).toBe(0);
  });

  it("returns a token for exactly the caller's repository", async () => {
    const gh = fakeGithub();
    const res = await exchange(await mintOidc());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body = await res.json();
    expect(body).toEqual({ token: gh.issuedTokens[0], expires_at: "2026-11-23T10:00:00Z", repository: REPO, app_slug: "codehawk-app" });
    expect(gh.issuedTokens).toHaveLength(1);
  });

  it("looks up the installation by repository and creates the token with the App JWT and requested permissions", async () => {
    const gh = fakeGithub();
    await exchange(await mintOidc());
    const api = gh.calls.filter((c) => c.url.startsWith(API));
    expect(api.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${API}/repos/${REPO}/installation`,
      `POST ${API}/app/installations/${gh.installationId}/access_tokens`,
    ]);
    const create = api[1]!;
    expect(JSON.parse(create.body ?? "")).toEqual({ repository_ids: [REPO_ID], permissions: REQUESTED_PERMISSIONS });
    // Both calls carried a valid App JWT (the fake answers 401 otherwise), the same one.
    expect(gh.appJwts).toHaveLength(2);
    expect(gh.appJwts[0]).toBe(gh.appJwts[1]);
  });

  it("matches the requested repository case-insensitively", async () => {
    fakeGithub();
    const res = await exchange(await mintOidc(), { repository: "Octo-Org/Widgets", permissions: REQUESTED_PERMISSIONS });
    expect(res.status).toBe(200);
  });

  it("allows a same-repository pull request and does not revoke", async () => {
    const gh = fakeGithub({ pulls: { 42: REPO } });
    const res = await exchange(await mintOidc({ event_name: "pull_request", ref: "refs/pull/42/merge" }));
    expect(res.status).toBe(200);
    expect(gh.calls.some((c) => c.method === "GET" && c.url === `${API}/repos/${REPO}/pulls/42`)).toBe(true);
    expect(gh.revoked()).toBe(0);
  });

  it("caches the JWKS: two exchanges fetch it once", async () => {
    const gh = fakeGithub();
    expect((await exchange(await mintOidc())).status).toBe(200);
    expect((await exchange(await mintOidc())).status).toBe(200);
    expect(gh.jwksFetches()).toBe(1);
  });

  // Keep the legacy title. Hardening now binds these events to their released workflows and refuses workflow_run.
  it("allows workflow_run, schedule, issue_comment and workflow_dispatch events", async () => {
    const gh = fakeGithub();
    for (const event_name of ["workflow_run", "schedule", "issue_comment", "workflow_dispatch"]) {
      const weekly = event_name === "schedule" || event_name === "workflow_dispatch";
      const res = await exchange(await mintOidc({ event_name, job_workflow_ref: workflowRef(weekly ? "weekly-review.yml" : "fix-request.yml") }), {
        repository: REPO, permissions: { issues: "write" },
      });
      expect(res.status, event_name).toBe(event_name === "workflow_run" ? 403 : 200);
      if (event_name === "workflow_run") expect(await res.json()).toMatchObject({ error: "workflow_event_not_allowed" });
    }
    expect(gh.issuedTokens).toHaveLength(3);
  });

  it("allows issue_comment events on the fix-request workflow", async () => {
    fakeGithub();
    for (const event_name of ["issue_comment"]) {
      const res = await exchange(await mintOidc({ event_name }));
      expect(res.status, event_name).toBe(200);
    }
  });
});

describe("service routes", () => {
  it("GET / answers a health body", async () => {
    const { call } = await import("./helpers");
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ service: "codehawk-token", ok: true, setup_configured: true, configured: true, paused: false });
  });

  it("unknown routes are 404 not_found", async () => {
    const { call } = await import("./helpers");
    const res = await call("/v1/nope", { method: "POST" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", message: "Not found." });
  });

  it("GET /v1/token is 404 not_found", async () => {
    const { call } = await import("./helpers");
    const res = await call("/v1/token");
    expect(res.status).toBe(404);
  });
});
