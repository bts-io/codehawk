import { workflowRef } from "./helpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/oidc";
import { consentAllows } from "../src/consent";
import { ERRORS } from "../src/errors";
import { CONSENT_ALLOW_LIMIT, CONSENT_MAX_BYTES, CONSENT_PATH, RELATED_LIMIT, RelatedReason, RelatedTokenRequest, RelatedTokenResponse } from "../src/schemas";
import { API, call, captureLogs, exchange, fakeGithub, mintOidc, privateKeyChunks, REPO } from "./helpers";

beforeEach(() => clearJwksCache());
afterEach(() => vi.restoreAllMocks());

const LIB = "octo-org/lib";
const API_REPO = "octo-org/api";
const DOCS = "octo-org/docs";
const CANARY = "consent-canary-7f3e91";
/** Fresh installation ids so per-installation rate windows never carry over between tests. */
let nextId = 9101;
const install = (...repos: string[]) => {
  const id = nextId++;
  return { id, installed: Object.fromEntries([REPO, ...repos].map((r) => [r, id])) };
};
const allowFile = (allow: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ _comment: CANARY, pr_review: { rules: [CANARY] }, related_context: { allow }, ...extra });

async function related(jwt: string | undefined, body: unknown = { repository: REPO, repositories: [LIB] }, bindings: Partial<Env> = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (jwt !== undefined) headers.authorization = `Bearer ${jwt}`;
  return call("/v1/token/related", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }, bindings);
}

const mintRelated = (overrides: Record<string, unknown> = {}, opts?: Parameters<typeof mintOidc>[1]) =>
  mintOidc({ event_name: "pull_request", ref: "refs/pull/42/merge", job_workflow_ref: workflowRef("pr-review.yml"), ...overrides }, opts);

const creates = (gh: ReturnType<typeof fakeGithub>) => gh.calls.filter((c) => c.url.startsWith(API) && c.url.endsWith("/access_tokens"));
const contentReads = (gh: ReturnType<typeof fakeGithub>) => gh.calls.filter((c) => c.url.includes("/contents/"));
const apiCalls = (gh: ReturnType<typeof fakeGithub>) => gh.calls.filter((c) => c.url.startsWith(API));

describe("schemas and constants", () => {
  it("fixes the limits, the consent path and the reason codes", () => {
    expect(RELATED_LIMIT).toBe(3);
    expect(CONSENT_PATH).toBe(".github/codehawk.json");
    expect(CONSENT_MAX_BYTES).toBe(65536);
    expect(CONSENT_ALLOW_LIMIT).toBe(20);
    expect(RelatedReason.options).toEqual(["other_owner", "same_repository", "not_installed", "no_consent_file", "invalid_consent_file", "not_allowed", "private_to_public"]);
    expect(ERRORS.too_many_repositories).toEqual([400, "Request related context for at most 3 repositories."]);
  });
});

describe("consentAllows", () => {
  const caller = "octo-org/widgets";
  it("matches an exact entry or the owner wildcard, ignoring case", () => {
    expect(consentAllows(allowFile(["octo-org/widgets"]), caller)).toBe("allowed");
    expect(consentAllows(allowFile(["OCTO-ORG/Widgets"]), caller)).toBe("allowed");
    expect(consentAllows(allowFile(["octo-org/*"]), caller)).toBe("allowed");
    expect(consentAllows(allowFile(["Octo-Org/*"]), "OCTO-ORG/widgets")).toBe("allowed");
    expect(consentAllows(`﻿${allowFile(["octo-org/widgets"])}`, caller)).toBe("allowed");
  });
  it("is not_allowed without a matching entry or without the setting", () => {
    expect(consentAllows(allowFile(["octo-org/other"]), caller)).toBe("not_allowed");
    expect(consentAllows(allowFile(["other-org/widgets", "other-org/*"]), caller)).toBe("not_allowed");
    expect(consentAllows(allowFile([]), caller)).toBe("not_allowed");
    expect(consentAllows(JSON.stringify({ pr_review: {} }), caller)).toBe("not_allowed");
    expect(consentAllows(JSON.stringify({ related_context: {} }), caller)).toBe("not_allowed");
    expect(consentAllows(allowFile(["octo-org/widgets-x"]), caller)).toBe("not_allowed");
  });
  it("is invalid_consent_file for anything that is not a readable allow list", () => {
    for (const text of [
      "{not json", "[]", "null", "\"text\"",
      JSON.stringify({ related_context: [] }), JSON.stringify({ related_context: "octo-org/widgets" }),
      allowFile("octo-org/widgets"), allowFile([1]), allowFile(["widgets"]), allowFile(["octo-org/wid*"]), allowFile(["*/*"]),
      allowFile(Array.from({ length: CONSENT_ALLOW_LIMIT + 1 }, (_, i) => `octo-org/r${i}`)),
    ]) expect(consentAllows(text, caller), text).toBe("invalid_consent_file");
    expect(consentAllows(allowFile(Array.from({ length: CONSENT_ALLOW_LIMIT }, (_, i) => `octo-org/r${i}`)), caller)).toBe("not_allowed");
  });
});

describe("POST /v1/token/related consent", () => {
  it("issues one contents read token for a repository whose default-branch file allows the caller", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/widgets"]) } });
    const res = await related(await mintRelated());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json() as Record<string, unknown>;
    expect(RelatedTokenResponse.safeParse(body).success).toBe(true);
    const [probe, final] = gh.issuedTokens;
    expect(body).toEqual({ token: final, expires_at: "2026-11-23T10:00:00Z", repository: REPO, allowed: [LIB], refused: [] });
    expect(creates(gh).map((c) => JSON.parse(c.body!))).toEqual([
      { repositories: ["widgets", "lib"], permissions: { contents: "read", pull_requests: "read" } },
      { repositories: ["lib"], permissions: { contents: "read" } },
    ]);
    expect(gh.revokedTokens).toEqual([probe]);
    const reads = contentReads(gh);
    expect(reads.map((c) => c.url)).toEqual([`${API}/repos/octo-org/lib/contents/.github/codehawk.json`]);
    expect(reads[0]!.auth).toBe(`Bearer ${probe}`);
  });

  for (const [callerPrivate, relatedPrivate, allowed] of [[false, true, false], [true, true, true], [false, false, true]] as const) {
    it(`API visibility: A private=${callerPrivate}, B private=${relatedPrivate}, allowed=${allowed}`, async () => {
      const { installed } = install(LIB);
      const gh = fakeGithub({ pulls: { 42: REPO }, installed, repositories: { [REPO]: { private: callerPrivate }, [LIB]: { private: relatedPrivate } },
        consent: { [LIB]: allowFile(["octo-org/*"]) } });
      const res = await related(await mintRelated({ repository_visibility: callerPrivate ? "public" : "private" }));
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toEqual({ token: allowed ? gh.issuedTokens[1] : null, expires_at: allowed ? "2026-11-23T10:00:00Z" : null,
        repository: REPO, allowed: allowed ? [LIB] : [], refused: allowed ? [] : [{ repository: LIB, reason: "private_to_public" }] });
      const metadata = gh.calls.filter((c) => [ `${API}/repos/${REPO}`, `${API}/repos/${LIB}` ].includes(c.url));
      expect(metadata.map((c) => c.url)).toEqual([`${API}/repos/${REPO}`, `${API}/repos/${LIB}`]);
      for (const c of metadata) expect(c.auth).toBe(`Bearer ${gh.issuedTokens[0]}`);
      expect(contentReads(gh)).toHaveLength(allowed ? 1 : 0);
      expect(creates(gh)).toHaveLength(allowed ? 2 : 1);
      expect(gh.revokedTokens).toEqual([gh.issuedTokens[0]]);
    });
  }

  it("fails closed on unavailable or invalid API visibility and revokes the probe", async () => {
    for (const repository of [REPO, LIB]) {
      for (const response of [() => new Response("upstream", { status: 500 }), () => Response.json({ private: "false" }),
        () => Response.json({}), () => { throw new Error(CANARY); }]) {
        const { installed } = install(LIB);
        const gh = fakeGithub({ pulls: { 42: REPO }, installed, repositories: { [repository]: response }, consent: { [LIB]: allowFile(["octo-org/*"]) } });
        const res = await related(await mintRelated());
        expect(res.status).toBe(502);
        expect(((await res.json()) as { error: string }).error).toBe("github_error");
        expect(contentReads(gh)).toHaveLength(0);
        expect(gh.revokedTokens).toEqual([gh.issuedTokens[0]]);
        vi.restoreAllMocks();
        clearJwksCache();
      }
    }
  });

  it("private_to_public takes precedence even when the consent file is absent", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, repositories: { [REPO]: { private: false }, [LIB]: { private: true } } });
    const res = await related(await mintRelated());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: null, expires_at: null, repository: REPO, allowed: [],
      refused: [{ repository: LIB, reason: "private_to_public" }] });
    expect(contentReads(gh)).toHaveLength(0);
    expect(gh.revokedTokens).toEqual([gh.issuedTokens[0]]);
  });

  it("revokes the probe when the final token mint fails", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile([REPO]) } });
    const original = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let mints = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.url.endsWith("/access_tokens") && ++mints === 2) return new Response("upstream", { status: 500 });
      return original(input, init);
    });
    const res = await related(await mintRelated());
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("github_error");
    expect(mints).toBe(2);
    expect(gh.revokedTokens).toEqual([gh.issuedTokens[0]]);
  });

  it("accepts the owner wildcard", async () => {
    const { installed } = install(LIB);
    fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/*"]) } });
    const body = await (await related(await mintRelated())).json() as { allowed: string[] };
    expect(body.allowed).toEqual([LIB]);
  });

  it("refuses with no_consent_file when the repository has no settings file, and issues nothing to the caller", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed });
    const res = await related(await mintRelated());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: null, expires_at: null, repository: REPO, allowed: [], refused: [{ repository: LIB, reason: "no_consent_file" }] });
    expect(creates(gh)).toHaveLength(1);
    expect(gh.revokedTokens).toEqual([gh.issuedTokens[0]]);
  });

  it("refuses with not_allowed when the allow list does not name the caller", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/other"]) } });
    expect(await (await related(await mintRelated())).json()).toMatchObject({ token: null, refused: [{ repository: LIB, reason: "not_allowed" }] });
    expect(creates(gh)).toHaveLength(1);
  });

  it("refuses with invalid_consent_file for a broken file, a directory and an oversized file", async () => {
    const { installed } = install(LIB, API_REPO, DOCS);
    const big = JSON.stringify({ related_context: { allow: ["octo-org/widgets"] }, pad: "x".repeat(CONSENT_MAX_BYTES) });
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: {
      [LIB]: "{broken",
      [API_REPO]: () => new Response(JSON.stringify([{ type: "file", name: "a" }]), { status: 200, headers: { "content-type": "application/json" } }),
      [DOCS]: big,
    } });
    const res = await related(await mintRelated(), { repository: REPO, repositories: [LIB, API_REPO, DOCS] });
    expect(await res.json()).toEqual({ token: null, expires_at: null, repository: REPO, allowed: [], refused: [
      { repository: LIB, reason: "invalid_consent_file" },
      { repository: API_REPO, reason: "invalid_consent_file" },
      { repository: DOCS, reason: "invalid_consent_file" },
    ] });
    expect(creates(gh)).toHaveLength(1);
  });

  it("refuses another owner and the caller itself without any GitHub call for them", async () => {
    const { installed } = install();
    const gh = fakeGithub({ pulls: { 42: REPO }, installed: { ...installed, "other-org/lib": 1 } });
    const res = await related(await mintRelated(), { repository: REPO, repositories: ["other-org/lib", "Octo-Org/Widgets"] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: null, expires_at: null, repository: REPO, allowed: [], refused: [
      { repository: "other-org/lib", reason: "other_owner" },
      { repository: "Octo-Org/Widgets", reason: "same_repository" },
    ] });
    expect(apiCalls(gh).map((c) => c.url)).toEqual([`${API}/repos/${REPO}/installation`]);
    expect(creates(gh)).toHaveLength(0);
  });

  it("refuses not_installed when the App installation does not cover the repository or is another installation", async () => {
    const { installed } = install();
    const gh = fakeGithub({ pulls: { 42: REPO }, installed: { ...installed, [API_REPO]: 1 }, consent: { [LIB]: allowFile(["octo-org/*"]), [API_REPO]: allowFile(["octo-org/*"]) } });
    const res = await related(await mintRelated(), { repository: REPO, repositories: [LIB, API_REPO] });
    expect(await res.json()).toEqual({ token: null, expires_at: null, repository: REPO, allowed: [], refused: [
      { repository: LIB, reason: "not_installed" },
      { repository: API_REPO, reason: "not_installed" },
    ] });
    expect(creates(gh)).toHaveLength(0);
    expect(contentReads(gh)).toHaveLength(0);
  });

  it("refuses more than three repositories before any GitHub call", async () => {
    const gh = fakeGithub({ pulls: { 42: REPO } });
    const res = await related(await mintRelated(), { repository: REPO, repositories: [LIB, API_REPO, DOCS, "octo-org/four"] });
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "too_many_repositories", message: "Request related context for at most 3 repositories." });
    expect(gh.calls).toHaveLength(0);
  });

  it("refuses malformed bodies with invalid_request", async () => {
    const gh = fakeGithub({ pulls: { 42: REPO } });
    for (const body of [
      { repository: REPO, repositories: [] },
      { repository: REPO, repositories: [LIB, "OCTO-ORG/LIB"] },
      { repository: REPO, repositories: ["lib"] },
      ...["octo-org/.", "octo-org/..", "octo-org/", "/lib", "octo-org//lib"].map((name) => ({ repository: REPO, repositories: [name] })),
      { repository: REPO, repositories: [LIB], permissions: { contents: "read" } },
      { repositories: [LIB] },
      "not json",
    ]) {
      const res = await related(await mintRelated(), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
    }
    expect(apiCalls(gh)).toHaveLength(0);
  });

  it("partly allows: the token covers exactly the consenting repositories, in request order", async () => {
    const { installed } = install(LIB, API_REPO, DOCS);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/widgets"]), [DOCS]: allowFile(["octo-org/*"]) } });
    const res = await related(await mintRelated(), { repository: REPO, repositories: [DOCS, API_REPO, LIB] });
    const body = await res.json() as Record<string, unknown>;
    expect(body).toEqual({ token: gh.issuedTokens[1], expires_at: "2026-11-23T10:00:00Z", repository: REPO,
      allowed: [DOCS, LIB], refused: [{ repository: API_REPO, reason: "no_consent_file" }] });
    expect(JSON.parse(creates(gh)[0]!.body!)).toEqual({ repositories: ["widgets", "docs", "api", "lib"], permissions: { contents: "read", pull_requests: "read" } });
    expect(JSON.parse(creates(gh)[1]!.body!)).toEqual({ repositories: ["docs", "lib"], permissions: { contents: "read" } });
  });

  it("the returned token is contents read only, never the probe, and never covers the caller or a refused repository", async () => {
    const { id, installed } = install(LIB, API_REPO);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/widgets"]) } });
    const body = await (await related(await mintRelated(), { repository: REPO, repositories: [LIB, API_REPO] })).json() as { token: string };
    const grant = gh.tokenBodies[body.token]!;
    expect(grant).toEqual({ repositories: ["lib"], permissions: { contents: "read" } });
    expect(body.token).not.toBe(gh.issuedTokens[0]);
    expect(gh.revokedTokens).not.toContain(body.token);
    expect(creates(gh).map((c) => c.url)).toEqual([
      `${API}/app/installations/${id}/access_tokens`, `${API}/app/installations/${id}/access_tokens`]);
  });

  it("reads the file on the default branch: no ref and no other path", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/widgets"]) } });
    await related(await mintRelated());
    for (const c of contentReads(gh)) {
      expect(new URL(c.url).search).toBe("");
      expect(new URL(c.url).pathname).toBe("/repos/octo-org/lib/contents/.github/codehawk.json");
      expect(c.method).toBe("GET");
    }
  });

  it("a GitHub failure while reading consent is github_error, and the probe is still revoked", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: () => new Response("upstream", { status: 500 }) } });
    const res = await related(await mintRelated());
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("github_error");
    expect(creates(gh)).toHaveLength(1);
    expect(gh.revokedTokens).toEqual([gh.issuedTokens[0]]);
  });
});

describe("POST /v1/token/related refusals match /v1/token", () => {
  it("needs a Bearer token", async () => {
    fakeGithub({ pulls: { 42: REPO } });
    const res = await related(undefined);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("missing_token");
  });

  it("refuses pull_request_target", async () => {
    const gh = fakeGithub({ pulls: { 42: REPO } });
    const res = await related(await mintRelated({ event_name: "pull_request_target", ref: "refs/heads/main" }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("event_not_allowed");
    expect(creates(gh)).toHaveLength(0);
  });

  it("refuses a repository that is not the signed one", async () => {
    fakeGithub({ pulls: { 42: REPO } });
    const res = await related(await mintRelated(), { repository: "octo-org/other", repositories: [LIB] });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("repository_mismatch");
  });

  it("refuses when the caller itself is not installed", async () => {
    fakeGithub({ pulls: { 42: REPO }, installed: {} });
    const res = await related(await mintRelated());
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("not_installed");
  });

  it("refuses a pull request event without a pull ref", async () => {
    fakeGithub({ pulls: { 42: REPO } });
    const res = await related(await mintRelated({ event_name: "pull_request", ref: "refs/heads/main" }));
    expect(((await res.json()) as { error: string }).error).toBe("invalid_claims");
  });

  it("a same-repository pull request checks the head with a probe that also covers the caller", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ installed, pulls: { 42: REPO }, consent: { [LIB]: allowFile(["octo-org/widgets"]) } });
    const res = await related(await mintRelated({ event_name: "pull_request", ref: "refs/pull/42/merge" }));
    expect(res.status).toBe(200);
    expect(JSON.parse(creates(gh)[0]!.body!)).toEqual({ repositories: ["widgets", "lib"], permissions: { contents: "read", pull_requests: "read" } });
    expect(JSON.parse(creates(gh)[1]!.body!)).toEqual({ repositories: ["lib"], permissions: { contents: "read" } });
    const pull = gh.calls.find((c) => c.url === `${API}/repos/${REPO}/pulls/42`);
    expect(pull?.auth).toBe(`Bearer ${gh.issuedTokens[0]}`);
    expect(gh.revokedTokens).toEqual([gh.issuedTokens[0]]);
  });

  it("a fork pull request is fork_pull_request: the probe is revoked and no token is issued", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ installed, pulls: { 42: "someone/widgets" }, consent: { [LIB]: allowFile(["octo-org/widgets"]) } });
    const res = await related(await mintRelated({ event_name: "pull_request", ref: "refs/pull/42/merge" }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("fork_pull_request");
    expect(creates(gh)).toHaveLength(1);
    expect(gh.revokedTokens).toEqual([gh.issuedTokens[0]]);
    expect(contentReads(gh)).toHaveLength(0);
  });
});

describe("replay and rate limit", () => {
  it("the same OIDC token twice is replayed_token the second time", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/widgets"]) } });
    const jwt = await mintRelated();
    expect((await related(jwt)).status).toBe(200);
    const second = await related(jwt);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe("replayed_token");
    expect(creates(gh)).toHaveLength(2);
  });

  it("one OIDC token is admitted once across both routes", async () => {
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/widgets"]) } });
    const jwt = await mintRelated();
    expect((await exchange(jwt)).status).toBe(200);
    const second = await related(jwt);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe("replayed_token");
    expect(creates(gh)).toHaveLength(1);
  });

  it("related requests share the per-installation rate window with /v1/token", async () => {
    // All three requests must land in the same fixed window.
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_030_000);
    const { installed } = install(LIB);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/widgets"]) } });
    const limit = { RATE_LIMIT_MAX: "2" };
    expect((await exchange(await mintRelated(), undefined, limit)).status).toBe(200);
    expect((await related(await mintRelated(), undefined, limit)).status).toBe(200);
    const over = await related(await mintRelated(), undefined, limit);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(creates(gh)).toHaveLength(3);
  });
});

describe("nothing private leaves the Worker", () => {
  const LOG_KEYS = ["msg", "outcome", "repository_id", "installation_id", "run_id", "event_name", "allowed", "refused"];

  it("no file content, probe token, OIDC token or key in the response or the logs, and one log line with counts only", async () => {
    const { id, installed } = install(LIB, API_REPO);
    const gh = fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: allowFile(["octo-org/widgets"]), [API_REPO]: allowFile(["octo-org/other"]) } });
    const logs = captureLogs();
    const oidc = await mintRelated();
    const res = await related(oidc, { repository: REPO, repositories: [LIB, API_REPO] });
    const text = `${[...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${await res.text()}`;
    const [probe, final] = gh.issuedTokens;
    for (const secret of [CANARY, "related_context", "pr_review", probe!, oidc, ...gh.appJwts, ...privateKeyChunks()]) {
      expect(text).not.toContain(secret);
    }
    expect(text.split(final!)).toHaveLength(2);
    expect(logs.lines).toHaveLength(1);
    const entry = logs.lines[0]!.args[0] as Record<string, unknown>;
    expect(entry).toMatchObject({ msg: "related", outcome: "issued", installation_id: id, allowed: 1, refused: 1, event_name: "pull_request" });
    for (const key of Object.keys(entry)) expect(LOG_KEYS).toContain(key);
    for (const line of logs.text()) {
      for (const secret of [CANARY, probe!, final!, oidc, "octo-org/lib", "octo-org/api", ...gh.appJwts]) expect(line).not.toContain(secret);
    }
  });

  it("a refusal logs one line with its outcome", async () => {
    fakeGithub({ pulls: { 42: REPO } });
    const logs = captureLogs();
    await related(await mintRelated(), { repository: REPO, repositories: [LIB, API_REPO, DOCS, "octo-org/four"] });
    expect(logs.lines).toEqual([{ level: "log", args: [{ msg: "related", outcome: "too_many_repositories" }] }]);
  });

  it("a thrown GitHub call is github_error, logged with msg related and without upstream text", async () => {
    const { installed } = install(LIB);
    fakeGithub({ pulls: { 42: REPO }, installed, consent: { [LIB]: () => { throw new Error(`boom ${CANARY}`); } } });
    const logs = captureLogs();
    const res = await related(await mintRelated());
    expect(res.status).toBe(502);
    expect(logs.lines).toHaveLength(1);
    expect((logs.lines[0]!.args[0] as Record<string, unknown>).msg).toBe("related");
    expect(logs.lines[0]!.args[0]).toMatchObject({ msg: "related", outcome: "github_error" });
    for (const line of logs.text()) expect(line).not.toContain(CANARY);
  });

  it("a request where nothing is allowed logs outcome none_allowed with the counts", async () => {
    const { installed } = install(LIB);
    fakeGithub({ pulls: { 42: REPO }, installed });
    const logs = captureLogs();
    expect((await related(await mintRelated())).status).toBe(200);
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]!.args[0]).toMatchObject({ msg: "related", outcome: "none_allowed", allowed: 0, refused: 1 });
  });
});

it.each(["octo-org/.", "octo-org/..", "octo-org/", "/lib", "octo-org//lib"])("rejects invalid related repository %s at the schema", (name) => {
  expect(RelatedTokenRequest.safeParse({ repository: "octo-org/widgets", repositories: [name] }).success).toBe(false);
});
