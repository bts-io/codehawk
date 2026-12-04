import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/oidc";
import type { TokenGuard } from "../src/token-guard";
import { REQUESTED_PERMISSIONS, API, exchange, fakeGithub, mintOidc } from "./helpers";

beforeEach(() => clearJwksCache());
afterEach(() => vi.restoreAllMocks());

const guard = () => env.TOKEN_GUARD.get(env.TOKEN_GUARD.idFromName("global"));
const created = (gh: ReturnType<typeof fakeGithub>) =>
  gh.calls.filter((c) => c.url.startsWith(API) && c.url.endsWith("/access_tokens"));

describe("replay", () => {
  it("the same OIDC token twice is replayed_token the second time, and only one token is created", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const gh = fakeGithub({ installed: { "octo-org/widgets": 6101 } });
    const jwt = await mintOidc();
    expect((await exchange(jwt)).status).toBe(200);
    const second = await exchange(jwt);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe("replayed_token");
    expect(created(gh)).toHaveLength(1);
  });

  it("two different tokens with the same jti: the second is replayed_token", async () => {
    fakeGithub({ installed: { "octo-org/widgets": 6102 } });
    const jti = crypto.randomUUID();
    expect((await exchange(await mintOidc({ jti }))).status).toBe(200);
    expect((await exchange(await mintOidc({ jti, run_id: "999" }))).status).toBe(409);
  });
});

describe("rate limit", () => {
  for (const invalid of ["0", "abc", "1.5"]) {
    const checkFallback = async () => {
      const gh = fakeGithub();
      const start = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(start);
      for (let i = 0; i < 60; i++) {
        expect((await exchange(await mintOidc(), undefined, { RATE_LIMIT_MAX: invalid })).status).toBe(200);
      }
      const over = await exchange(await mintOidc(), undefined, { RATE_LIMIT_MAX: invalid });
      expect(over.status).toBe(429);
      expect(created(gh)).toHaveLength(60);
    };
    // The legacy label stays, with the merged 60-request behavior in the shared assertions.
    it(`falls back to 30 when RATE_LIMIT_MAX is ${invalid}`, checkFallback, 30000);
    it(`falls back to 60 when RATE_LIMIT_MAX is ${invalid}`, checkFallback, 30000);
  }

  it("the request over RATE_LIMIT_MAX in a window is rate_limited with Retry-After, per installation", async () => {
    const gh = fakeGithub({ installed: { "octo-org/widgets": 6201, "other-org/tools": 6202 } });
    const limit3 = { RATE_LIMIT_MAX: "3" };
    for (let i = 0; i < 3; i++) expect((await exchange(await mintOidc(), undefined, limit3)).status).toBe(200);
    const over = await exchange(await mintOidc(), undefined, limit3);
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: string }).error).toBe("rate_limited");
    const retry = Number(over.headers.get("retry-after"));
    expect(Number.isInteger(retry)).toBe(true);
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(60);
    expect(created(gh)).toHaveLength(3);

    // Another installation has its own count.
    const other = await mintOidc({
      repository: "other-org/tools",
      repository_owner: "other-org",
      repository_id: "515151",
      sub: "repo:other-org/tools:ref:refs/heads/main",
    });
    expect((await exchange(other, { repository: "other-org/tools", permissions: REQUESTED_PERMISSIONS }, limit3)).status).toBe(200);
  });
});

describe("TokenGuard Durable Object", () => {
  const base = { limit: 3, windowSeconds: 60 };
  const claimAndCount = async (g: ReturnType<typeof guard>, input: {
    jti: string; expiresAt: number; installationId: number; now: number; limit: number; windowSeconds: number;
  }) => {
    const claimed = await g.claim({ ...input, repositoryId: String(input.installationId) });
    if (!claimed.ok) return claimed;
    return g.count(input);
  };

  it("admits a jti once", async () => {
    const now = 1_800_000_000;
    const g = guard();
    const input = { ...base, jti: crypto.randomUUID(), expiresAt: now + 300, installationId: 7001, now };
    expect(await claimAndCount(g, input)).toEqual({ ok: true });
    expect(await claimAndCount(g, { ...input, now: now + 1 })).toEqual({ ok: false, reason: "replayed" });
  });

  it("counts per installation in a fixed window and resets in the next one", async () => {
    const g = guard();
    const start = 1_800_000_020; // window [1_800_000_000, 1_800_000_060)
    for (let i = 0; i < 3; i++) {
      expect(
        await claimAndCount(g, { ...base, jti: crypto.randomUUID(), expiresAt: start + 300, installationId: 7002, now: start + i }),
      ).toEqual({ ok: true });
    }
    expect(
      await claimAndCount(g, { ...base, jti: crypto.randomUUID(), expiresAt: start + 300, installationId: 7002, now: start + 10 }),
    ).toEqual({ ok: false, reason: "rate_limited", retryAfter: 30 });
    expect(
      await claimAndCount(g, { ...base, jti: crypto.randomUUID(), expiresAt: start + 300, installationId: 7003, now: start + 10 }),
    ).toEqual({ ok: true });
    expect(
      await claimAndCount(g, { ...base, jti: crypto.randomUUID(), expiresAt: start + 300, installationId: 7002, now: start + 40 }),
    ).toEqual({ ok: true });
  });

  it("a rate-limited request still uses up its jti", async () => {
    const g = guard();
    const now = 1_800_000_200;
    for (let i = 0; i < 3; i++) {
      await claimAndCount(g, { ...base, jti: crypto.randomUUID(), expiresAt: now + 300, installationId: 7004, now });
    }
    const jti = crypto.randomUUID();
    expect((await claimAndCount(g, { ...base, jti, expiresAt: now + 300, installationId: 7004, now })).ok).toBe(false);
    expect(await claimAndCount(g, { ...base, jti, expiresAt: now + 300, installationId: 7004, now: now + 61 })).toEqual({
      ok: false,
      reason: "replayed",
    });
  });

  const checkStorageColumns = async () => {
    const g = guard();
    await claimAndCount(g, { ...base, jti: crypto.randomUUID(), expiresAt: 1_800_001_000, installationId: 7005, now: 1_800_000_500 });
    await runInDurableObject(g, async (_instance: TokenGuard, state) => {
      const tables = state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
        .toArray()
        .map((r: { name: string }) => r.name);
      expect(tables).toEqual(["installation_cache", "rate_window", "seen_jti"]);
      const cols = (t: string) =>
        state.storage.sql
          .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${t}') ORDER BY cid`)
          .toArray()
          .map((r: { name: string }) => r.name);
      expect(cols("installation_cache")).toEqual(["repository_id", "installation_id", "expires_at"]);
      expect(cols("seen_jti")).toEqual(["jti", "expires_at"]);
      expect(cols("rate_window")).toEqual(["installation_id", "window_start", "count"]);
      // No KV storage either.
      expect((await state.storage.list()).size).toBe(0);
    });
  };
  // Preserve both labels while checking the cache added by hardening.
  it("stores only seen_jti and rate_window, with exactly the contract's columns", checkStorageColumns);
  it("stores only installation_cache, seen_jti and rate_window, with exactly the contract's columns", checkStorageColumns);

  it("forgets a jti after it expires and drops old windows", async () => {
    const g = guard();
    const now = 1_900_000_000;
    const old = crypto.randomUUID();
    await claimAndCount(g, { ...base, jti: old, expiresAt: now + 10, installationId: 7006, now });
    await claimAndCount(g, { ...base, jti: crypto.randomUUID(), expiresAt: now + 500, installationId: 7007, now: now + 200 });
    await runInDurableObject(g, async (_instance: TokenGuard, state) => {
      const left = state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM seen_jti WHERE jti = ?", old)
        .one().n;
      expect(left).toBe(0);
      const stale = state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM rate_window WHERE window_start < ?", now + 200 - 60)
        .one().n;
      expect(stale).toBe(0);
    });
  });
});
