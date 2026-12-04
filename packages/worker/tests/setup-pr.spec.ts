import { afterEach, describe, expect, it, vi } from "vitest";
import { SETUP_BRANCH, SETUP_PULL_TITLE, findSetupPull, upsertSetupPullRequest } from "../../shared/src/setup-pr";
import { API, captureLogs } from "./helpers";
import { REPO, fakeSetupGithub } from "./setup-fake";

afterEach(() => vi.restoreAllMocks());

async function writeToken(fake: ReturnType<typeof fakeSetupGithub>) {
  const res = await fetch(`${API}/app/installations/9001/access_tokens`, { method: "POST", body: JSON.stringify({ repositories: ["widgets"], permissions: { contents: "write", pull_requests: "write" } }) });
  return (await res.json<{ token: string }>()).token;
}
const input = { repository: REPO, defaultBranch: "main", files: [{ path: ".github/codehawk.json", content: "{}\n" }, { path: "README.md", content: "x" }], commitMessage: "chore(codehawk): update Code Hawk settings", body: "Body" };

describe("setup pull request writer", () => {
  it("names the branch and title shared with #16", () => {
    expect(SETUP_BRANCH).toBe("codehawk/setup");
    expect(SETUP_PULL_TITLE).toBe("Set up Code Hawk");
  });

  it("creates the branch and pull request with every file in one commit", async () => {
    const fake = fakeSetupGithub();
    const token = await writeToken(fake);
    const result = await upsertSetupPullRequest({ api: API, token }, input);
    expect(result).toEqual({ ok: true, created: true, number: 12, url: `https://github.com/${REPO}/pull/12` });
    expect(fake.trees).toHaveLength(1);
    expect(fake.trees[0]!.base_tree).toBe("tree-mainsha");
    expect(fake.trees[0]!.tree.map((f) => f.path)).toEqual([".github/codehawk.json", "README.md"]);
    expect(fake.commits).toEqual([expect.objectContaining({ parents: ["mainsha"], message: input.commitMessage })]);
  });

  it("ignores an open pull request from a fork or against another base", async () => {
    const fake = fakeSetupGithub({ openPull: { number: 3, head: "h", headRepo: "someone/widgets" } });
    const token = await writeToken(fake);
    expect(await findSetupPull({ api: API, token }, REPO)).toBeNull();
    const fake2 = fakeSetupGithub({ openPull: { number: 3, head: "h", base: "develop" } });
    expect(await findSetupPull({ api: API, token: await writeToken(fake2) }, REPO)).toBeNull();
  });

  it("reports a moved branch when the non-force update is refused", async () => {
    const fake = fakeSetupGithub({ openPull: { number: 7, head: "headsha" } });
    const token = await writeToken(fake);
    const original = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (i, init) => {
      const req = i instanceof Request ? i : new Request(String(i), init);
      if (req.method === "PATCH") return new Response("{}", { status: 422 });
      return original(i, init);
    });
    expect(await upsertSetupPullRequest({ api: API, token }, input)).toEqual({ ok: false, error: "setup_branch_moved" });
  });
});


describe("shared writer additions for installation setup", () => {
  it("createOnly refuses an open setup pull without writes", async () => {
    const fake = fakeSetupGithub({ openPull: { number: 7, head: "headsha" } });
    const token = await writeToken(fake);
    const start = fake.calls.length;
    expect(await upsertSetupPullRequest({ api: API, token }, { ...input, createOnly: true })).toEqual({ ok: false, error: "setup_pull_open" });
    expect(fake.calls.slice(start).every((c) => c.method === "GET")).toBe(true);
  });

  it("maps the reference creation race to setup_branch_exists", async () => {
    const fake = fakeSetupGithub({ respond: (r) => r.method === "POST" && r.url.endsWith("/git/refs") ? Response.json({ message: "Reference already exists" }, { status: 422 }) : undefined });
    expect(await upsertSetupPullRequest({ api: API, token: await writeToken(fake) }, input)).toEqual({ ok: false, error: "setup_branch_exists" });
    expect(fake.refsDeleted).toEqual([]);
  });

  it.each([403, 404, 409, 422])("maps another reference refusal %s to refused", async (status) => {
    const fake = fakeSetupGithub({ respond: (r) => r.method === "POST" && r.url.endsWith("/git/refs") ? Response.json({ message: "Refused" }, { status }) : undefined });
    expect(await upsertSetupPullRequest({ api: API, token: await writeToken(fake) }, input)).toEqual({ ok: false, error: "refused" });
  });

  it.each([429, 403])("returns the rate limit wait for %s", async (status) => {
    const fake = fakeSetupGithub({ respond: (r) => r.url.includes("/pulls?") ? Response.json({}, { status, headers: { "retry-after": "42" } }) : undefined });
    expect(await upsertSetupPullRequest({ api: API, token: await writeToken(fake) }, input)).toEqual({ ok: false, error: "rate_limited", retryAfter: 42 });
  });

  it("uses reset time or null when retry-after is absent", async () => {
    const reset = Math.floor(Date.now() / 1000) + 120;
    for (const headers of [{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }, {}] as Record<string, string>[]) {
      const fake = fakeSetupGithub({ respond: (r) => r.url.includes("/pulls?") ? Response.json({}, { status: 429, headers }) : undefined });
      const result = await upsertSetupPullRequest({ api: API, token: await writeToken(fake) }, input);
      expect(result).toMatchObject({ ok: false, error: "rate_limited", retryAfter: "x-ratelimit-reset" in headers ? expect.any(Number) : null });
    }
  });

  it.each([500, 429])("removes its new branch after pull creation fails with %s", async (status) => {
    const fake = fakeSetupGithub({ respond: (r) => r.method === "POST" && r.url.endsWith("/pulls") ? Response.json({}, { status }) : undefined });
    const result = await upsertSetupPullRequest({ api: API, token: await writeToken(fake) }, input);
    expect(result).toMatchObject({ ok: false, error: status === 429 ? "rate_limited" : "github_error" });
    expect(fake.refsDeleted).toEqual([`/repos/${REPO}/git/refs/heads/codehawk/setup`]);
  });

  it("leaves App signing to GitHub with only message, tree and parents", async () => {
    const fake = fakeSetupGithub();
    await upsertSetupPullRequest({ api: API, token: await writeToken(fake) }, input);
    expect(Object.keys(fake.commits[0]!).sort()).toEqual(["message", "parents", "tree"]);
    expect(fake.trees[0]!.tree).toEqual(input.files.map((f) => ({ ...f, mode: "100644", type: "blob" })));
  });

  it("sets a ten second timeout on every writer request", async () => {
    const fake = fakeSetupGithub();
    const token = await writeToken(fake);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const start = fake.calls.length;
    await upsertSetupPullRequest({ api: API, token }, input);
    expect(fake.signals.slice(start).every(Boolean)).toBe(true);
    expect(timeout.mock.calls).toHaveLength(fake.calls.length - start);
    expect(timeout.mock.calls.every(([ms]) => ms === 10_000)).toBe(true);
  });

  it("logs nothing", async () => {
    const fake = fakeSetupGithub();
    const token = await writeToken(fake);
    const logs = captureLogs();
    await upsertSetupPullRequest({ api: API, token }, input);
    expect(logs.lines).toEqual([]);
  });
});
