import { describe, expect, it } from "vitest";
import { SETUP_PULL_TITLE, upsertSetupPullRequest } from "./setup-pr.ts";

// Contract #17: the setup pull request writer moves to shared so the action can use it, and gains two additive inputs:
// `expectedBase` (the commit the caller read the file at) and `title` (used only when the pull request is created).

const API = "https://api.github.test";
const REPO = "octo-org/widgets";
const MAIN = "1".repeat(40);
const HEAD = "2".repeat(40);

function fakeFetch({ openPull = null as null | { number: number; head: string }, leftover = null as null | { sha: string; aheadBy: number } } = {}) {
  let leftoverRef = leftover
  const calls: { method: string; path: string; body: unknown; headers: Headers }[] = [];
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const fetch = async (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body, headers: new Headers(init.headers) });
    const base = `/repos/${REPO}`;
    if (method === "GET" && url.pathname === `${base}/pulls`) {
      return json(openPull ? [{ number: openPull.number, html_url: `https://github.com/${REPO}/pull/${openPull.number}`, head: { sha: openPull.head, ref: "codehawk/setup", repo: { full_name: REPO } }, base: { ref: "main" } }] : []);
    }
    if (method === "GET" && url.pathname === `${base}/git/ref/heads/codehawk/setup`)
      return leftoverRef ? json({ ref: "refs/heads/codehawk/setup", object: { sha: leftoverRef.sha } }) : json({ message: "Not Found" }, 404);
    if (method === "GET" && leftoverRef && url.pathname === `${base}/compare/main...${leftoverRef.sha}`) return json({ ahead_by: leftoverRef.aheadBy, status: leftoverRef.aheadBy ? "diverged" : "behind" });
    if (method === "DELETE" && url.pathname === `${base}/git/refs/heads/codehawk/setup`) { leftoverRef = null; return new Response(null, { status: 204 }); }
    if (method === "GET" && url.pathname === `${base}/git/ref/heads/main`) return json({ ref: "refs/heads/main", object: { sha: MAIN } });
    if (method === "GET" && url.pathname.startsWith(`${base}/git/commits/`)) return json({ sha: url.pathname.split("/").pop(), tree: { sha: "tree-1" } });
    if (method === "POST" && url.pathname === `${base}/git/trees`) return json({ sha: "tree-2" }, 201);
    if (method === "POST" && url.pathname === `${base}/git/commits`) return json({ sha: "3".repeat(40) }, 201);
    if (method === "POST" && url.pathname === `${base}/git/refs`) return json({ ref: "refs/heads/codehawk/setup" }, 201);
    if (method === "PATCH" && url.pathname === `${base}/git/refs/heads/codehawk/setup`) return json({ ref: "refs/heads/codehawk/setup" });
    if (method === "POST" && url.pathname === `${base}/pulls`) return json({ number: 12, html_url: `https://github.com/${REPO}/pull/12` }, 201);
    return json({ message: "unexpected" }, 599);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

const input = { repository: REPO, defaultBranch: "main", files: [{ path: ".github/codehawk.json", content: "{}\n" }], commitMessage: "chore(codehawk): x", body: "Body" };
const writes = (calls: { method: string }[]) => calls.filter((c) => c.method !== "GET");

describe("shared setup pull request writer", () => {
  it("uses the injected fetch and user agent", async () => {
    const fake = fakeFetch();
    await upsertSetupPullRequest({ api: API, token: "t", userAgent: "codehawk-action", fetch: fake.fetch }, input);
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls) {
      expect(call.headers.get("user-agent")).toBe("codehawk-action");
      expect(call.headers.get("authorization")).toBe("Bearer t");
    }
  });

  it("refuses without writing when the open setup pull request moved past expectedBase", async () => {
    const fake = fakeFetch({ openPull: { number: 9, head: HEAD } });
    const result = await upsertSetupPullRequest({ api: API, token: "t", fetch: fake.fetch }, { ...input, expectedBase: MAIN });
    expect(result).toEqual({ ok: false, error: "setup_branch_moved" });
    expect(writes(fake.calls)).toEqual([]);
  });

  it("refuses without writing when the default branch moved past expectedBase", async () => {
    const fake = fakeFetch();
    const result = await upsertSetupPullRequest({ api: API, token: "t", fetch: fake.fetch }, { ...input, expectedBase: HEAD });
    expect(result).toEqual({ ok: false, error: "setup_branch_moved" });
    expect(writes(fake.calls)).toEqual([]);
  });

  it("adds a commit on top of the open pull request when expectedBase is its head", async () => {
    const fake = fakeFetch({ openPull: { number: 9, head: HEAD } });
    const result = await upsertSetupPullRequest({ api: API, token: "t", fetch: fake.fetch }, { ...input, expectedBase: HEAD, title: "Ignored when adding" });
    expect(result).toEqual({ ok: true, created: false, number: 9, url: `https://github.com/${REPO}/pull/9` });
    const commit = fake.calls.find((c) => c.method === "POST" && c.path.endsWith("/git/commits"));
    expect((commit!.body as { parents: string[] }).parents).toEqual([HEAD]);
    expect(fake.calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toBe(false);
  });

  it("opens the pull request with the given title, or the setup title when none is given", async () => {
    const titled = fakeFetch();
    expect(await upsertSetupPullRequest({ api: API, token: "t", fetch: titled.fetch }, { ...input, expectedBase: MAIN, title: "Update Code Hawk settings" }))
      .toEqual({ ok: true, created: true, number: 12, url: `https://github.com/${REPO}/pull/12` });
    const pull = titled.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"));
    expect(pull!.body).toMatchObject({ title: "Update Code Hawk settings", head: "codehawk/setup", base: "main", body: "Body" });
    const plain = fakeFetch();
    await upsertSetupPullRequest({ api: API, token: "t", fetch: plain.fetch }, input);
    expect(plain.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"))!.body).toMatchObject({ title: SETUP_PULL_TITLE });
  });

  it("is importable without node: modules, so the Worker can bundle it", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./setup-pr.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from "node:/);
  });

  it("replaces a leftover setup branch whose commits are all on the default branch", async () => {
    const fake = fakeFetch({ leftover: { sha: HEAD, aheadBy: 0 } });
    const result = await upsertSetupPullRequest({ api: API, token: "t", fetch: fake.fetch }, input);
    expect(result).toMatchObject({ ok: true });
    const order = fake.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace(`/repos/${REPO}`, "")}`);
    expect(order[0]).toBe("DELETE /git/refs/heads/codehawk/setup");
    expect(order).toContain("POST /pulls");
  });

  it("still refuses a leftover setup branch with commits the default branch does not have", async () => {
    const fake = fakeFetch({ leftover: { sha: HEAD, aheadBy: 2 } });
    const result = await upsertSetupPullRequest({ api: API, token: "t", fetch: fake.fetch }, input);
    expect(result).toEqual({ ok: false, error: "setup_branch_exists" });
    expect(writes(fake.calls)).toEqual([]);
  });
});
