import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hooks } from "../src/hooks";
import { call, captureLogs, fakeGithub, sign } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const SECRET = "test-webhook-secret";

async function deliver(event: string, payload: unknown, opts: { signature?: string | null; raw?: string; bindings?: Partial<Env> } = {}) {
  const body = opts.raw ?? JSON.stringify(payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": crypto.randomUUID(),
  };
  const signature = opts.signature === undefined ? await sign(SECRET, body) : opts.signature;
  if (signature !== null) headers["x-hub-signature-256"] = signature;
  return call("/v1/webhook", { method: "POST", headers, body }, opts.bindings);
}

const installationCreated = {
  action: "created",
  installation: { id: 8001, account: { login: "octo-org" } },
  repositories: [
    { id: 1, name: "widgets", full_name: "octo-org/widgets", private: false },
    { id: 2, name: "tools", full_name: "octo-org/tools", private: true },
  ],
  sender: { login: "octocat" },
};

const reposAdded = {
  action: "added",
  installation: { id: 8002, account: { login: "octo-org" } },
  repository_selection: "selected",
  repositories_added: [{ id: 3, name: "gears", full_name: "octo-org/gears", private: false }],
  repositories_removed: [],
  sender: { login: "octocat" },
};

describe("POST /v1/webhook", () => {
  it("installation created calls the setup hook with only the installation", async () => {
    const hook = vi.spyOn(hooks, "onRepositoriesAdded").mockResolvedValue();
    const gh = fakeGithub();
    const res = await deliver("installation", installationCreated);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, handled: true });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0]![1]).toEqual({
      reason: "installation_created",
      installationId: 8001,
    });
    expect(gh.calls).toHaveLength(0);
  });

  it("installation_repositories added calls the setup hook without trusting payload repositories", async () => {
    const hook = vi.spyOn(hooks, "onRepositoriesAdded").mockResolvedValue();
    const res = await deliver("installation_repositories", reposAdded);
    expect(res.status).toBe(202);
    expect(hook.mock.calls[0]![1]).toEqual({
      reason: "repositories_added",
      installationId: 8002,
    });
  });

  it("other events and actions are accepted and not handled", async () => {
    const hook = vi.spyOn(hooks, "onRepositoriesAdded").mockResolvedValue();
    const logs = captureLogs();
    for (const [event, payload] of [
      ["installation", { ...installationCreated, action: "deleted" }],
      ["installation_repositories", { ...reposAdded, action: "removed" }],
      ["push", { ref: "refs/heads/main" }],
    ] as const) {
      const res = await deliver(event, payload);
      expect(res.status, `${event}`).toBe(202);
      expect(await res.json()).toEqual({ ok: true, handled: event !== "push" });
    }
    expect(hook).not.toHaveBeenCalled();
    expect(logs.lines).toHaveLength(3);
    for (const [index, line] of logs.lines.entries()) expect(line.args[0]).toMatchObject({ msg: "webhook", outcome: index < 2 ? "forgotten" : "ignored" });
  });

  it("ping is 200", async () => {
    const logs = captureLogs();
    const res = await deliver("ping", { zen: "Keep it logically awesome." });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]!.args[0]).toMatchObject({ msg: "webhook", event: "ping", outcome: "pong" });
  });

  it("a missing, malformed or wrong signature is invalid_signature and the hook is not called", async () => {
    const hook = vi.spyOn(hooks, "onRepositoriesAdded").mockResolvedValue();
    const body = JSON.stringify(installationCreated);
    const cases: (string | null)[] = [
      null,
      "sha1=abcdef",
      "sha256=zz",
      "sha256=" + "0".repeat(64),
      await sign("another-secret", body),
      await sign(SECRET, `${body} `),
    ];
    for (const signature of cases) {
      const res = await deliver("installation", installationCreated, { signature, raw: body });
      expect(res.status, String(signature)).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid_signature", message: "Webhook signature does not match." });
    }
    expect(hook).not.toHaveBeenCalled();
  });

  it("a signed body that is not JSON, or a handled event with the wrong shape, is invalid_request", async () => {
    const hook = vi.spyOn(hooks, "onRepositoriesAdded").mockResolvedValue();
    expect((await deliver("installation", null, { raw: "{nope" })).status).toBe(400);
    const bad = await deliver("installation", { action: "created", installation: { id: "x" }, repositories: [] });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_request");
    expect(hook).not.toHaveBeenCalled();
  });

  it("a body over 1 MiB is payload_too_large", async () => {
    const res = await deliver("push", { pad: "x".repeat(1024 * 1024 + 10) });
    expect(res.status).toBe(413);
  });

  it("without CODEHAWK_WEBHOOK_SECRET it is not_configured", async () => {
    const res = await deliver("installation", installationCreated, { bindings: { CODEHAWK_WEBHOOK_SECRET: undefined } });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("not_configured");
  });

  it("a hook failure is 500 hook_failed so GitHub can redeliver, and the log carries no payload", async () => {
    vi.spyOn(hooks, "onRepositoriesAdded").mockRejectedValue(new Error("setup broke for octo-org/widgets"));
    const logs = captureLogs();
    const res = await deliver("installation", installationCreated);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe("hook_failed");
    for (const line of logs.text()) {
      expect(line).not.toContain("octo-org/widgets");
      expect(line).not.toContain("octocat");
      expect(line).not.toContain(SECRET);
    }
  });

  it("logs one structured line per delivery with ids and outcome only", async () => {
    vi.spyOn(hooks, "onRepositoriesAdded").mockResolvedValue();
    const logs = captureLogs();
    await deliver("installation", installationCreated);
    expect(logs.lines).toHaveLength(1);
    const [line] = logs.lines;
    expect(line!.level).toBe("log");
    expect(line!.args).toHaveLength(1);
    const entry = line!.args[0] as Record<string, unknown>;
    expect(entry.msg).toBe("webhook");
    expect(entry.event).toBe("installation");
    expect(entry.delivery).toEqual(expect.any(String));
    for (const key of Object.keys(entry)) expect(["msg", "event", "action", "delivery", "installation_id", "outcome"]).toContain(key);
    expect(entry.outcome).toBe("handled");
    expect(env.CODEHAWK_WEBHOOK_SECRET).toBe(SECRET);
  });
});

it("omits unverified event and delivery headers from failed signature logs", async () => {
  const logs = captureLogs();
  const res = await call("/v1/webhook", {
    method: "POST",
    headers: { "x-github-event": "untrusted-event", "x-github-delivery": "untrusted-delivery" },
    body: "{}",
  });
  expect(res.status).toBe(401);
  expect(logs.lines).toHaveLength(1);
  expect(logs.lines[0]!.args).toEqual([{ msg: "webhook", outcome: "invalid_signature" }]);
});
