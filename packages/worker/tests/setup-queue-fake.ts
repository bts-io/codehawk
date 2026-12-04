import { runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { SetupQueue } from "../src/setup-queue";

type Stub = DurableObjectStub<SetupQueue>;
export async function nextQueueRun(stub: Stub) {
  const last = await runInDurableObject(stub, (_i, state) => state.storage.sql.exec<{ value: number }>("SELECT value FROM setup_state WHERE key = 'last_run_at'").toArray()[0]?.value ?? 0);
  vi.spyOn(Date, "now").mockReturnValue(Math.max(Date.now() + 60_000, (last + 60) * 1000));
}

/** Discover fixture repositories through list jobs without processing the resulting write jobs. */
export async function enqueueRepositories(stub: Stub, input: { delivery: string; installationId: number; now: number; repositories: { id: number; fullName: string }[] }, beforeDiscovery?: () => Promise<void>) {
  const { repositories, ...job } = input;
  const result = await stub.enqueue(job);
  await beforeDiscovery?.();
  if (result.duplicate) return result;
  const fetchMock = vi.mocked(fetch), original = fetchMock.getMockImplementation();
  fetchMock.mockImplementation(async (input, init) => {
    const req = new Request(String(input), init), url = new URL(req.url);
    if (req.method === "POST" && url.pathname.endsWith("/access_tokens")) return Response.json({ token: "fixture-list-token", expires_at: "2099-01-01T00:00:00Z" }, { status: 201 });
    if (url.pathname === "/installation/token") return new Response(null, { status: 204 });
    if (url.pathname === "/installation/repositories") {
      const page = Number(url.searchParams.get("page"));
      return Response.json({ repositories: repositories.slice((page - 1) * 100, page * 100).map((r) => ({ id: r.id, full_name: r.fullName })) });
    }
    throw new Error("Unexpected discovery request");
  });
  try {
    for (let page = 0; page <= Math.floor(repositories.length / 100); page++) {
      await nextQueueRun(stub);
      await runInDurableObject<SetupQueue, void>(stub, async (instance, state) => {
        // This fixture tests discovery and leaves write scheduling to the alarm tests.
        state.storage.sql.exec("INSERT OR REPLACE INTO setup_state (key, value) VALUES ('discovery_runs', 0)");
        await instance.alarm();
      });
    }
    expect(await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("SELECT 1 FROM setup_lists WHERE installation_id = ?", job.installationId).toArray())).toEqual([]);
  } finally {
    fetchMock.mockImplementation(original!);
  }
  await nextQueueRun(stub);
  return result;
}
