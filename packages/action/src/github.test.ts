import type { Fetch } from "./github.ts";
import { test } from "vitest";
import assert from "node:assert/strict";
import { blobUrl, createGitHub, defang, fingerprintMarker, fingerprintOf, LABELS } from "./github.ts";

function fakeApi(handler: (method: string, path: string, body: Record<string, unknown> | undefined) => [number, unknown]) {
  const calls: { method: string; path: string; body: Record<string, unknown> | undefined; headers?: Record<string, string> | undefined }[] = [];
  const fetch: Fetch = async (url, init) => {
    const path = url.replace("https://api.github.com", "");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method: init.method!, path, body, headers: init.headers as Record<string, string> });
    const [status, data] = handler(init.method!, path, body);
    return new Response(data === undefined ? "" : JSON.stringify(data), { status });
  };
  return { calls, fetch };
}

const repo = "example/example-repo";

test("defang breaks all person and team mentions but leaves emails alone", () => {
  assert.equal(defang("cc @alice and @org/team"), "cc @​alice and @​org/team");
  assert.equal(defang("@@alice `@bob`"), "@@​alice `@​bob`");
  assert.equal(defang("@bob first"), "@​bob first");
  assert.equal(defang("mail a@b.com"), "mail a@b.com");
  assert.equal(defang("`@types/node`"), "`@​types/node`");
});

test("the fingerprint marker round-trips", () => {
  assert.equal(fingerprintOf(`text\n\n${fingerprintMarker("abc123")}`), "abc123");
  assert.equal(fingerprintOf("no marker"), null);
});

test("blobUrl links the file at the commit and line", () => {
  assert.equal(
    blobUrl(repo, "deadbeef", "apps/web/src/a b.ts", 40),
    "https://github.com/example/example-repo/blob/deadbeef/apps/web/src/a%20b.ts#L40",
  );
});

test("createGitHub needs an owner/name repository and a token", () => {
  assert.throws(() => createGitHub({ repo: "nope", token: "t" }), /owner\/name/);
  assert.throws(() => createGitHub({ repo, token: "" }), /GITHUB_TOKEN/);
});

test("requests carry the token and API version", async () => {
  const { calls, fetch } = fakeApi(() => [201, { number: 1, html_url: "u" }]);
  await createGitHub({ repo, token: "t", fetch }).createIssue({ title: "x", body: "y", labels: [] });
  assert.equal(calls[0]!.headers!.authorization, "Bearer t");
  assert.equal(calls[0]!.headers!["x-github-api-version"], "2022-11-28");
});

test("issuesByFingerprint reads every page of open and closed bot issues and skips pull requests", async () => {
  const page1: { number: number; state?: string; title?: string; body: string; pull_request?: object }[] = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, state: "open", title: `t${i}`, body: fingerprintMarker(`f${i}`) }));
  page1[5] = { number: 6, pull_request: {}, body: fingerprintMarker("pr") };
  const page2 = [{ number: 500, state: "closed", title: "old", body: `x ${fingerprintMarker("aa11")}`, html_url: "u500" }];
  const { calls, fetch } = fakeApi((m, path) => [200, /&page=1$/.test(path) ? page1 : page2]);
  const map = await createGitHub({ repo, token: "t", fetch }).issuesByFingerprint();
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.path, /issues\?labels=codehawk&state=all&per_page=100&page=1$/);
  assert.deepEqual(map.get("aa11"), { number: 500, state: "closed", title: "old", url: "u500" });
  assert.equal(map.has("pr"), false);
  assert.equal(map.size, 100);
});

test("createIssue, comment and createReview defang what they post", async () => {
  const { calls, fetch } = fakeApi(() => [201, { number: 9, id: 3, html_url: "u" }]);
  const gh = createGitHub({ repo, token: "t", fetch });
  await gh.createIssue({ title: "@alice look", body: "ping @bob", labels: ["bug"] });
  await gh.comment(9, "@here");
  await gh.createReview({ pull: 7, commitId: "abc", body: "@team", comments: [{ path: "a.ts", line: 3, body: "@x" }] });
  assert.equal(calls[0]!.body!.title, "@​alice look");
  assert.equal(calls[0]!.body!.body, "ping @​bob");
  assert.equal(calls[1]!.path, `/repos/${repo}/issues/9/comments`);
  assert.equal(calls[1]!.body!.body, "@​here");
  assert.equal(calls[2]!.path, `/repos/${repo}/pulls/7/reviews`);
  assert.deepEqual(calls[2]!.body, {
    commit_id: "abc",
    event: "COMMENT",
    body: "@​team",
    comments: [{ path: "a.ts", line: 3, side: "RIGHT", body: "@​x" }],
  });
});

test("ensureLabels creates the missing labels and leaves existing ones", async () => {
  const exists = new Set(["bug", "security"]);
  const { calls, fetch } = fakeApi((m, path, body) =>
    exists.has(body!.name as string) ? [422, { errors: [{ code: "already_exists" }] }] : [201, body],
  );
  const created = await createGitHub({ repo, token: "t", fetch }).ensureLabels();
  assert.equal(calls.length, LABELS.length);
  assert.deepEqual(created, ["codehawk", "info", "severity: blocker", "severity: small", "severity: theoretical"]);
});

test("ensureLabels fails on a 422 that is not an existing label", async () => {
  const { fetch } = fakeApi(() => [422, { errors: [{ code: "invalid", field: "color" }] }]);
  await assert.rejects(createGitHub({ repo, token: "t", fetch }).ensureLabels(), /could not be created/);
});

test("an error status throws with the status", async () => {
  const { fetch } = fakeApi(() => [403, { message: "no" }]);
  await assert.rejects(createGitHub({ repo, token: "t", fetch }).comment(1, "x"), (e) => (e as import("./github.ts").GitHubError).status === 403);
});

function routedFetch(routes: (() => Response)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, init });
    const route = routes[calls.length - 1];
    return route!();
  };
  return { calls, fetch };
}

const authOf = (init: RequestInit) => Object.entries(init.headers ?? {}).find(([k]) => k.toLowerCase() === "authorization")?.[1];

test("requestText returns the body of a direct answer", async () => {
  const { calls, fetch } = routedFetch([() => new Response("log text", { status: 200 })]);
  const text = await createGitHub({ repo, token: "t", fetch }).requestText("GET", `/repos/${repo}/actions/jobs/1/logs`);
  assert.equal(text, "log text");
  assert.equal(authOf(calls[0]!.init), "Bearer t");
});

test("requestText follows the 302 and sends no Authorization header to another origin", async () => {
  const { calls, fetch } = routedFetch([
    () => new Response(null, { status: 302, headers: { location: "https://logs.example.net/blob?sig=1" } }),
    () => new Response("downloaded", { status: 200 }),
  ]);
  const text = await createGitHub({ repo, token: "t", fetch }).requestText("GET", `/repos/${repo}/actions/jobs/1/logs`);
  assert.equal(text, "downloaded");
  assert.equal(calls.length, 2);
  assert.equal(authOf(calls[0]!.init), "Bearer t");
  assert.equal(calls[1]!.url, "https://logs.example.net/blob?sig=1");
  assert.equal(authOf(calls[1]!.init), undefined);
  assert.equal(Object.keys(calls[1]!.init.headers ?? {}).some((k) => /^authorization$/i.test(k)), false);
});

test("requestText keeps only the last 5 MiB of a larger body", async () => {
  const mib = 1024 * 1024;
  const body = `${"a".repeat(mib)}${"b".repeat(5 * mib - 3)}END`;
  const { fetch } = routedFetch([() => new Response(body, { status: 200 })]);
  const text = await createGitHub({ repo, token: "t", fetch }).requestText("GET", `/repos/${repo}/actions/jobs/1/logs`);
  assert.equal(text.length, 5 * mib);
  assert.ok(text.endsWith("bEND"));
  assert.equal(text.includes("a"), false);
});

test("requestText throws a GitHubError with the status on a non-success final response", async () => {
  for (const [routes, status] of [
    [[() => new Response("gone", { status: 404 })], 404],
    [[() => new Response("no", { status: 403 })], 403],
    [[() => new Response(null, { status: 302, headers: { location: "https://logs.example.net/x" } }), () => new Response("boom", { status: 500 })], 500],
  ] as const) {
    const { fetch } = routedFetch(routes as unknown as (() => Response)[]);
    await assert.rejects(
      createGitHub({ repo, token: "t", fetch }).requestText("GET", `/repos/${repo}/actions/jobs/1/logs`),
      (error) => (error as Error).name === "GitHubError" && (error as import("./github.ts").GitHubError).status === status,
    );
  }
});
