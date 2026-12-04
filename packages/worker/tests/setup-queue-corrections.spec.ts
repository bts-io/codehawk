import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, captureLogs, sign } from "./helpers";
import { enqueueRepositories, nextQueueRun } from "./setup-queue-fake";
import type { SetupQueue } from "../src/setup-queue";

type Stub = DurableObjectStub<SetupQueue>;
const queue = (name: string): Stub => env.SETUP_QUEUE.get(env.SETUP_QUEUE.idFromName(name));
const now = () => Math.floor(Date.now() / 1000);
const largeInstallBody = new TextEncoder().encode(JSON.stringify({
  action: "created", installation: { id: 800000 }, repositories: "deliberately not an array", pad: "x".repeat(2_000_000),
}));
const largeInstallSignature = await sign("test-webhook-secret", largeInstallBody);

async function sql(stub: Stub, statement: string, ...args: unknown[]) {
  return runInDurableObject(stub, (_i, state) => state.storage.sql.exec(statement, ...args).toArray());
}
async function alarm(stub: Stub, bindings: Partial<Env> = {}) {
  await runInDurableObject<SetupQueue, void>(stub, async (instance) => {
    const original = Reflect.get(instance, "env");
    Reflect.set(instance, "env", { ...original, ...bindings });
    try { await instance.alarm(); } finally { Reflect.set(instance, "env", original); }
  });
}
function listing(count = 250, installations = 1) {
  const calls: string[] = [];
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const req = new Request(String(input), init), url = new URL(req.url);
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(req.headers.get("x-github-api-version")).toBe("2022-11-28");
    const page = Number(url.searchParams.get("page") ?? 1);
    if (url.pathname === "/app/installations") return Response.json(Array.from({ length: Math.min(100, Math.max(0, installations - (page - 1) * 100)) }, (_, i) => ({ id: (page - 1) * 100 + i + 1, suspended_at: null })));
    if (req.method === "POST" && url.pathname.endsWith("/access_tokens")) {
      expect(JSON.parse(await req.text())).toEqual({ permissions: { metadata: "read" } });
      return Response.json({ token: "listing-token", expires_at: "2099-01-01T00:00:00Z" }, { status: 201 });
    }
    if (url.pathname === "/installation/token") return new Response(null, { status: 204 });
    if (url.pathname === "/installation/repositories") return Response.json({ repositories: Array.from({ length: Math.min(100, Math.max(0, count - (page - 1) * 100)) }, (_, i) => ({ id: 1000 + (page - 1) * 100 + i, full_name: `private-owner/private-repo-${1000 + (page - 1) * 100 + i}` })) });
    return Response.json({}, { status: 404 });
  });
  return calls;
}
beforeEach(() => {
  // workerd schedules alarms on its real clock. Keep them in the future so only the test drives them.
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}, { status: 599 }));
});
afterEach(() => vi.restoreAllMocks());

describe("setup queue corrections", () => {
  it("accepts a signed 2 MB installation body without trusting its repository list, even while paused", async () => {
    const stub = queue("global");
    const response = await call("/v1/webhook", {
      method: "POST", body: largeInstallBody,
      headers: { "x-github-event": "installation", "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": largeInstallSignature },
    }, { CODEHAWK_DISABLED: "1" });
    expect(response.status).toBe(202);
    expect(await sql(stub, "SELECT installation_id FROM setup_lists")).toEqual([{ installation_id: 800000 }]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("pages a list job through all 250 repositories inside alarms and revokes every listing token", async () => {
    const stub = queue("correction-list");
    const calls = listing();
    const start = now();
    await stub.enqueue({ delivery: "aa", installationId: 1, now: start });
    for (let minute = 1; minute <= 3; minute++) {
      vi.mocked(Date.now).mockReturnValue((start + minute * 60) * 1000);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    }
    expect(await sql(stub, "SELECT COUNT(*) AS n FROM setup_jobs")).toEqual([{ n: 250 }]);
    expect(calls.filter((s) => s.includes("/installation/repositories?"))).toHaveLength(3);
    expect(calls.filter((s) => s === "DELETE /installation/token")).toHaveLength(3);
  });

  it("pause defers work by 300 seconds and makes no GitHub calls", async () => {
    const stub = queue("correction-pause");
    await stub.enqueue({ delivery: "ab", installationId: 1, now: now() });
    const at = now();
    await alarm(stub, { CODEHAWK_DISABLED: "1" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).toBeGreaterThanOrEqual((at + 300) * 1000);
  });

  it("the denylist stops a repository job through the alarm path without logging names", async () => {
    const stub = queue("correction-denied");
    const logs = captureLogs();
    await enqueueRepositories(stub, { delivery: "ac", installationId: 77, now: now(), repositories: [{ id: 100, fullName: "private-owner/private-repo" }] });
    vi.mocked(fetch).mockClear();
    await alarm(stub, { CODEHAWK_DENIED_INSTALLATIONS: [77] });
    expect(fetch).not.toHaveBeenCalled();
    expect(await sql(stub, "SELECT * FROM setup_jobs")).toEqual([]);
    expect(logs.lines.map((l) => l.args[0])).toContainEqual({ msg: "setup", outcome: "installation_denied", installation_id: 77, repository_id: 100 });
    expect(logs.text().join("\n")).not.toMatch(/private-owner|private-repo/);
  });

  it("alarm never throws when storage fails, logs only error and reschedules in 60 seconds", async () => {
    const stub = queue("correction-error");
    const logs = captureLogs();
    await sql(stub, "DROP TABLE setup_jobs");
    const at = now();
    await expect(alarm(stub)).resolves.toBeUndefined();
    expect(logs.lines.map((l) => l.args[0])).toContainEqual({ msg: "setup", outcome: "error" });
    expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).toBeGreaterThanOrEqual((at + 60) * 1000);
  });

  it("unsafe repository, owner and branch strings never enter logs", async () => {
    const stub = queue("correction-unsafe");
    const logs = captureLogs();
    await enqueueRepositories(stub, { delivery: "ad", installationId: 1, now: now(), repositories: [{ id: 101, fullName: "unsafe-owner/unsafe-repo/unsafe-branch" }] });
    await alarm(stub);
    expect(logs.text().join("\n")).not.toMatch(/unsafe-owner|unsafe-repo|unsafe-branch/);
  });

  it("removal keeps the forgotten outcome", async () => {
    const logs = captureLogs();
    const body = JSON.stringify({ action: "removed", installation: { id: 800001 }, repositories_removed: [{ id: 1 }] });
    const response = await call("/v1/webhook", { method: "POST", body, headers: { "x-github-event": "installation_repositories", "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await sign("test-webhook-secret", body) } });
    expect(response.status).toBe(202);
    expect(logs.lines.map((l) => l.args[0])).toContainEqual(expect.objectContaining({ outcome: "forgotten" }));
  });

  it("the hourly sweep discovers a missed repository but never retries a repository with an outcome", async () => {
    const stub = queue("correction-sweep");
    listing(2);
    await sql(stub, "INSERT INTO setup_history (repository_id) VALUES (?)", 1000);
    await sql(stub, "INSERT OR REPLACE INTO setup_state (key, value) VALUES ('sweep_at', 0)");
    await alarm(stub);
    await nextQueueRun(stub);
    await alarm(stub);
    expect(await sql(stub, "SELECT repository_id FROM setup_jobs")).toEqual([{ repository_id: 1001 }]);
  });

  it("a paused Worker sweeps nothing", async () => {
    const stub = queue("correction-sweep-pause");
    await sql(stub, "INSERT OR REPLACE INTO setup_state (key, value) VALUES ('sweep_at', 0)");
    await alarm(stub, { CODEHAWK_DISABLED: "1" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sweep pagination persists across alarms and each alarm stays below 50 subrequests", async () => {
    const stub = queue("correction-sweep-pages");
    const calls = listing(250, 250);
    await sql(stub, "INSERT OR REPLACE INTO setup_state (key, value) VALUES ('sweep_at', 0)");
    let previous = 0;
    for (let i = 0; i < 4; i++) {
      await nextQueueRun(stub);
      await alarm(stub);
      expect(calls.length - previous).toBeLessThanOrEqual(50);
      previous = calls.length;
    }
    expect(calls.some((s) => s.includes("/app/installations?per_page=100&page=2"))).toBe(true);
    expect(calls.some((s) => s.includes("/app/installations?per_page=100&page=3"))).toBe(true);
    expect(await sql(stub, "SELECT COUNT(*) AS n FROM setup_lists")).toEqual([{ n: 250 }]);
  });
});
