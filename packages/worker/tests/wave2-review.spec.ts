import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { setupApp } from "../src/setup/app";
import { readSettings, saveSettings } from "../src/setup/settings";
import { BASE, call, sign } from "./helpers";
import { fakeSetupGithub, ORIGIN, REPO, setupCall, signIn } from "./setup-fake";
import type { SetupQueue } from "../src/setup-queue";

// The same handlers must keep their admission checks when mounted under another route name.
setupApp.get("/setup/api/review-read", readSettings);
setupApp.post("/setup/api/review-save", saveSettings);
afterEach(() => vi.restoreAllMocks());

describe("wave 2 review regressions", () => {
  it("filters a denied installation while listing the allowed installation", async () => {
    const fake = fakeSetupGithub({ userInstallations: [9001, 9002] });
    const { session } = await signIn(fake);
    const res = await setupCall("/setup/api/repositories", { headers: { cookie: `__Host-codehawk-session=${session}` } }, { CODEHAWK_DENIED_INSTALLATIONS: [9001] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repositories: [{ full_name: REPO, installation_id: 9002 }], truncated: false });
    const listings = fake.calls.filter((c) => /\/user\/installations\/\d+\/repositories\?/.test(c.url));
    expect(listings.map((c) => new URL(c.url).pathname)).toEqual(["/user/installations/9002/repositories"]);
    expect(fake.installationTokens).toEqual([]);
  });

  it.each(["review-read", "review-save"].flatMap((route) => ["paused", "malformed"].map((reason) => ({ route, reason }))))("the $route handler refuses $reason regardless of route name", async ({ route, reason }) => {
    const fake = fakeSetupGithub();
    const { session, csrf } = await signIn(fake);
    const [bindings, error] = reason === "paused"
      ? [{ CODEHAWK_DISABLED: "1" }, "service_paused"] as const
      : [{ CODEHAWK_DENIED_INSTALLATIONS: "[]" }, "not_configured"] as const;
    const start = fake.calls.length;
    const res = await setupCall(`/setup/api/${route}?repository=${REPO}`, {
      method: route === "review-save" ? "POST" : "GET",
      headers: { cookie: `__Host-codehawk-session=${session}`, origin: ORIGIN, "content-type": "application/json", "x-codehawk-csrf": csrf },
      ...(route === "review-save" ? { body: JSON.stringify({ repository: REPO, form: { provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" } }, caps: {} } }) } : {}),
    }, bindings as unknown as Partial<Env>);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error });
    expect(fake.calls).toHaveLength(start);
    expect(fake.installationTokens).toEqual([]);
  });

  it.each(["203.0.113.7", undefined])("limits webhook IP %s before reading any body", async (ip) => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network disabled"));
    const limit = vi.fn(async () => ({ success: false }));
    const req = new Request(`${BASE}/v1/webhook`, { method: "POST", headers: { "x-github-event": "installation", ...(ip ? { "cf-connecting-ip": ip } : {}) }, body: "unread body" });
    const read = vi.spyOn(req, "arrayBuffer"), reader = vi.spyOn(req.body!, "getReader");
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, { ...env, TOKEN_IP_LIMITER: { limit } } as Env, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: "ip_rate_limited" });
    expect(res.headers.get("retry-after")).toBe("60");
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: `ip:${ip ?? "unknown"}` });
    expect(read).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores caller repository data and always enqueues discovery", async () => {
    const stub = env.SETUP_QUEUE.get(env.SETUP_QUEUE.idFromName("wave2-untrusted-list"));
    await stub.enqueue(Object.assign({ delivery: "untrusted-list", installationId: 42, now: Math.floor(Date.now() / 1000) }, { repositories: [{ id: 999, fullName: "untrusted/repo" }] }));
    expect(await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("SELECT * FROM setup_jobs").toArray())).toEqual([]);
    expect(await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("SELECT installation_id, page FROM setup_lists").toArray())).toEqual([{ installation_id: 42, page: 1 }]);
  });

  it("signed additions cannot run discovery more than once in 60 seconds", async () => {
    const stub = env.SETUP_QUEUE.get(env.SETUP_QUEUE.idFromName("global"));
    await runInDurableObject(stub, (_i, state) => {
      for (const table of ["setup_jobs", "setup_lists", "setup_state", "setup_deliveries"]) state.storage.sql.exec(`DELETE FROM ${table}`);
    });
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(String(input), init);
      requests.push(req.url);
      if (req.method === "POST" && req.url.endsWith("/access_tokens")) return Response.json({ token: "listing-token", expires_at: "2099-01-01T00:00:00Z" }, { status: 201 });
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      if (new URL(req.url).pathname === "/installation/repositories") return Response.json({ repositories: [] });
      throw new Error("Unexpected discovery request");
    });
    const start = Math.floor(Date.now() / 1000) * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const deliver = async (id: number) => {
      const body = JSON.stringify({ action: "added", installation: { id } });
      const res = await call("/v1/webhook", { method: "POST", body, headers: { "x-github-event": "installation_repositories", "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await sign("test-webhook-secret", body) } });
      expect(res.status).toBe(202);
    };
    const alarm = () => runInDurableObject<SetupQueue, void>(stub, (instance) => instance.alarm());
    await deliver(81001);
    clock.mockReturnValue(start + 5000);
    await alarm();
    expect(requests).toHaveLength(3);
    for (const offset of [10, 30, 64]) {
      clock.mockReturnValue(start + offset * 1000);
      await deliver(81001 + offset);
      await alarm();
      expect(requests).toHaveLength(3);
    }
    expect(await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("SELECT value FROM setup_state WHERE key = 'last_run_at'").toArray())).toEqual([{ value: start / 1000 + 5 }]);
    clock.mockReturnValue(start + 65000);
    await alarm();
    expect(requests).toHaveLength(6);
  });
});
