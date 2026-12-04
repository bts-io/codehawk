import { test } from "vitest";
import assert from "node:assert/strict";
import {
  bypassHeadersFor, checkPreviewUrl, findPreview, flowsTarget, forkComment, matchesEnvironment, previewComment, previewConfig,
  resolvePreviewPull, waitForPreview,
} from "./flows-preview.ts";
import { configuredSecrets } from "./flows-diagnosis.ts";
import { COMMENT_MARKER } from "./flows-comment.ts";

const REPO = "acme/shop";
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const BYPASS = "fixture-bypass-value-7c41e2";
const CLIENT_ID = "fixture-client-id-90d1";

const baseEnv = {
  FLOWS_TARGET: "preview",
  FLOWS_PREVIEW_ENVIRONMENTS: "Preview",
  FLOWS_PREVIEW_HOSTS: "*.vercel.app",
  FLOWS_PREVIEW_CREATORS: "vercel[bot]",
};

type Call = { method: string; path: string };
interface FakeRepo {
  pulls?: Record<string, unknown>[];
  deployments?: Record<string, unknown>[];
  statuses?: Record<number, Record<string, unknown>[]>;
}

/** A GitHub REST fake that answers only the read endpoints the preview lookup is allowed to use. */
function fakeGitHub({ pulls = [], deployments = [], statuses = {} }: FakeRepo = {}) {
  const calls: Call[] = [];
  const request = async (method: string, path: string) => {
    calls.push({ method, path });
    assert.equal(method, "GET", `${method} ${path}`);
    const [route, query = ""] = path.split("?");
    const params = new URLSearchParams(query);
    let match;
    if ((match = route!.match(/^\/repos\/acme\/shop\/pulls\/(\d+)$/))) {
      const pull = pulls.find((p) => String(p.number) === match![1]);
      if (!pull) throw Object.assign(new Error(`GET ${path} answered 404: `), { status: 404 });
      return { status: 200, data: pull };
    }
    if ((match = route!.match(/^\/repos\/acme\/shop\/commits\/([0-9a-f]{40})\/pulls$/))) {
      return { status: 200, data: pulls.filter((p) => (p.head as { sha: string }).sha === match![1]) };
    }
    if ((match = route!.match(/^\/repos\/acme\/shop\/deployments\/(\d+)\/statuses$/))) {
      return { status: 200, data: statuses[Number(match[1])] ?? [] };
    }
    if ((match = route!.match(/^\/repos\/acme\/shop\/deployments\/(\d+)$/))) {
      const deployment = deployments.find((d) => String(d.id) === match![1]);
      if (!deployment) throw Object.assign(new Error(`GET ${path} answered 404: `), { status: 404 });
      return { status: 200, data: deployment };
    }
    if (route === "/repos/acme/shop/deployments") {
      const page = Number(params.get("page") ?? "1");
      const list = deployments.filter((d) => d.sha === params.get("sha")).sort((a, b) => Number(b.id) - Number(a.id));
      return { status: 200, data: list.slice((page - 1) * 100, page * 100) };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { request, calls };
}

const pullFor = (number: number, { sha = SHA, fork = false, labels = ["hawk-browser-flows"], draft = false, state = "open" } = {}) => ({
  number, state, draft,
  head: { sha, repo: { full_name: fork ? "mallory/shop" : REPO } },
  base: { repo: { full_name: REPO } },
  labels: labels.map((name) => ({ name })),
});

const deployment = (id: number, { environment = "Preview", sha = SHA, creator = "vercel[bot]", production = false } = {}) => ({
  id, sha, environment, original_environment: environment, production_environment: production, transient_environment: true,
  creator: { login: creator }, payload: {},
});

const status = (id: number, state: string, { url = "https://shop-git-feature-acme.vercel.app", creator = "vercel[bot]", log = "https://vercel.com/acme/shop/logs" } = {}) => ({
  id, state, environment_url: url, target_url: log, log_url: log, creator: { login: creator }, description: "",
});

test("the target defaults to container and only container or preview is accepted", () => {
  assert.equal(flowsTarget({}), "container");
  assert.equal(flowsTarget({ FLOWS_TARGET: "" }), "container");
  assert.equal(flowsTarget({ FLOWS_TARGET: "container" }), "container");
  assert.equal(flowsTarget({ FLOWS_TARGET: "preview" }), "preview");
  assert.throws(() => flowsTarget({ FLOWS_TARGET: "staging" }), { message: 'FLOWS_TARGET must be "container" or "preview"' });
});

test("preview settings are parsed from trusted caller inputs with no bypass by default", () => {
  const config = previewConfig({ ...baseEnv, FLOWS_PREVIEW_ENVIRONMENTS: "Preview, Preview*", FLOWS_PREVIEW_HOSTS: "*.vercel.app preview.example.com",
    FLOWS_PREVIEW_CREATORS: "vercel[bot] netlify[bot]" });
  assert.deepEqual(config, {
    environments: ["Preview", "Preview*"],
    hosts: ["*.vercel.app", "preview.example.com"],
    creators: ["vercel[bot]", "netlify[bot]"],
    label: "hawk-browser-flows",
    bypass: null,
    deploymentId: null,
    waitSeconds: 600,
  });
  assert.equal(previewConfig({ ...baseEnv, FLOWS_PREVIEW_LABEL: "run-previews" }).label, "run-previews");
  assert.equal(previewConfig({ ...baseEnv, FLOWS_DEPLOYMENT_ID: "4242" }).deploymentId, 4242);
});

test("preview settings refuse missing lists, loose hosts, unknown bypass kinds and container settings", () => {
  const refuses = (env: Record<string, string>, message: string) => assert.throws(() => previewConfig({ ...baseEnv, ...env }), { message });
  refuses({ FLOWS_PREVIEW_ENVIRONMENTS: " " }, "FLOWS_PREVIEW_ENVIRONMENTS must list at least one environment name pattern");
  refuses({ FLOWS_PREVIEW_HOSTS: "" }, "FLOWS_PREVIEW_HOSTS must list at least one host such as *.vercel.app");
  refuses({ FLOWS_PREVIEW_CREATORS: "" }, "FLOWS_PREVIEW_CREATORS must list at least one deployment creator login");
  for (const host of ["*", "*.app", "https://x.vercel.app", "x.vercel.app:443", "*.*.vercel.app", "192.0.2.1", "x.vercel.app/path"]) {
    refuses({ FLOWS_PREVIEW_HOSTS: host }, `FLOWS_PREVIEW_HOSTS entry ${host} is not a hostname or *.suffix with at least two labels`);
  }
  refuses({ FLOWS_PREVIEW_BYPASS: "netlify" }, 'FLOWS_PREVIEW_BYPASS must be "none", "vercel" or "cloudflare-access"');
  refuses({ FLOWS_PREVIEW_BYPASS: "vercel" }, "FLOWS_PREVIEW_BYPASS vercel needs CODEHAWK_PREVIEW_BYPASS_SECRET");
  refuses({ FLOWS_PREVIEW_BYPASS: "cloudflare-access", CODEHAWK_PREVIEW_BYPASS_SECRET: BYPASS },
    "FLOWS_PREVIEW_BYPASS cloudflare-access needs CODEHAWK_PREVIEW_BYPASS_CLIENT_ID and CODEHAWK_PREVIEW_BYPASS_SECRET");
  refuses({ CODEHAWK_PREVIEW_BYPASS_SECRET: BYPASS }, "CODEHAWK_PREVIEW_BYPASS_SECRET is set but FLOWS_PREVIEW_BYPASS is none");
  refuses({ CODEHAWK_APPLICATION_IMAGE: `registry.example.com/shop@sha256:${"c".repeat(64)}` },
    "CODEHAWK_APPLICATION_IMAGE and CODEHAWK_APPLICATION_COMMAND are not used with FLOWS_TARGET preview");
  refuses({ CODEHAWK_APPLICATION_COMMAND: '["npm","start"]' },
    "CODEHAWK_APPLICATION_IMAGE and CODEHAWK_APPLICATION_COMMAND are not used with FLOWS_TARGET preview");
  refuses({ FLOWS_DEPLOYMENT_ID: "12abc" }, "FLOWS_DEPLOYMENT_ID must be a deployment id");
});

test("each host's bypass becomes its documented header names", () => {
  assert.deepEqual(previewConfig({ ...baseEnv, FLOWS_PREVIEW_BYPASS: "vercel", CODEHAWK_PREVIEW_BYPASS_SECRET: BYPASS }).bypass,
    { kind: "vercel", headers: { "x-vercel-protection-bypass": BYPASS } });
  assert.deepEqual(previewConfig({ ...baseEnv, FLOWS_PREVIEW_HOSTS: "*.shop.pages.dev", FLOWS_PREVIEW_BYPASS: "cloudflare-access",
    CODEHAWK_PREVIEW_BYPASS_CLIENT_ID: CLIENT_ID, CODEHAWK_PREVIEW_BYPASS_SECRET: BYPASS }).bypass,
  { kind: "cloudflare-access", headers: { "cf-access-client-id": CLIENT_ID, "cf-access-client-secret": BYPASS } });
  assert.throws(() => previewConfig({ ...baseEnv, FLOWS_PREVIEW_BYPASS: "vercel", CODEHAWK_PREVIEW_BYPASS_SECRET: "line\nbreak-value" }),
    { message: "CODEHAWK_PREVIEW_BYPASS_SECRET must be one line of at most 512 characters" });
});

test("bypass values are redacted wherever configured secrets are, whatever their length", () => {
  const secrets = configuredSecrets({ env: { CODEHAWK_PREVIEW_BYPASS_SECRET: "short", CODEHAWK_PREVIEW_BYPASS_CLIENT_ID: CLIENT_ID } });
  assert.ok(secrets.includes("short"));
  assert.ok(secrets.includes(CLIENT_ID));
});

test("environment patterns match whole names with star as the only wildcard", () => {
  assert.equal(matchesEnvironment(["Preview"], "Preview"), true);
  assert.equal(matchesEnvironment(["Preview"], "preview"), false);
  assert.equal(matchesEnvironment(["Preview"], "Preview shop"), false);
  assert.equal(matchesEnvironment(["Preview*"], "Preview shop"), true);
  assert.equal(matchesEnvironment(["deploy-preview-*"], "deploy-preview-12"), true);
  assert.equal(matchesEnvironment(["Pre.iew"], "Preview"), false);
  assert.equal(matchesEnvironment(["Production", "Preview"], "Production"), true);
});

test("a preview address must be https on an allowed host with no credentials, port or IP literal", () => {
  const hosts = ["*.vercel.app", "preview.example.com"];
  assert.deepEqual(checkPreviewUrl("https://shop-git-feature-acme.vercel.app/some/path?q=1#x", hosts),
    { ok: true, origin: "https://shop-git-feature-acme.vercel.app" });
  assert.deepEqual(checkPreviewUrl("https://Preview.Example.com", hosts), { ok: true, origin: "https://preview.example.com" });
  const refused = (raw: unknown, reason: string) => assert.deepEqual(checkPreviewUrl(raw, hosts), { ok: false, reason });
  refused(undefined, "the deployment status has no environment_url");
  refused("", "the deployment status has no environment_url");
  refused("not a url", "the address is not a valid URL");
  refused("http://shop.vercel.app", "the address must use https");
  refused("https://user:pw@shop.vercel.app", "the address must not contain a user name or password");
  refused("https://shop.vercel.app:8443", "the address must not name a port");
  refused("https://93.184.216.34", "the address must use a host name, not an IP address");
  refused("https://[::1]", "the address must use a host name, not an IP address");
  refused("https://vercel.app", "the host vercel.app is not in preview-hosts");
  refused("https://shop.vercel.app.evil.test", "the host shop.vercel.app.evil.test is not in preview-hosts");
  refused("https://shop.vercel.app.", "the host shop.vercel.app. is not in preview-hosts");
  refused("https://evilvercel.app", "the host evilvercel.app is not in preview-hosts");
});

test("bypass headers go only to the preview origin, never to another host or scheme", () => {
  const bypass = { origin: "https://shop.vercel.app", headers: { "x-vercel-protection-bypass": BYPASS } };
  assert.deepEqual(bypassHeadersFor(bypass, "https://shop.vercel.app/api/auth/sign-in"), { "x-vercel-protection-bypass": BYPASS });
  assert.deepEqual(bypassHeadersFor(bypass, "https://other.vercel.app/"), {});
  assert.deepEqual(bypassHeadersFor(bypass, "http://shop.vercel.app/"), {});
  assert.deepEqual(bypassHeadersFor(bypass, "https://shop.vercel.app.evil.test/"), {});
  assert.deepEqual(bypassHeadersFor(bypass, "https://cdn.example.test/app.js"), {});
  assert.deepEqual(bypassHeadersFor(bypass, "not a url"), {});
  assert.deepEqual(bypassHeadersFor(null, "https://shop.vercel.app/"), {});
});

test("a preview lookup without a number finds its open same-repository pull request by head SHA", async () => {
  const github = fakeGitHub({ pulls: [pullFor(7), pullFor(3, { sha: OTHER_SHA })] });
  assert.deepEqual(await resolvePreviewPull({ github, repo: REPO, sha: SHA, pull: undefined, label: "hawk-browser-flows" }), { kind: "run", number: 7 });
  assert.deepEqual(github.calls, [{ method: "GET", path: `/repos/acme/shop/commits/${SHA}/pulls?per_page=100` }]);
});

test("a pull_request run reads its own pull request and needs the head to still be the tested SHA", async () => {
  const github = fakeGitHub({ pulls: [pullFor(7)] });
  assert.deepEqual(await resolvePreviewPull({ github, repo: REPO, sha: SHA, pull: "7", label: "hawk-browser-flows" }), { kind: "run", number: 7 });
  assert.deepEqual(github.calls, [{ method: "GET", path: "/repos/acme/shop/pulls/7" }]);
  assert.deepEqual(await resolvePreviewPull({ github: fakeGitHub({ pulls: [pullFor(7, { sha: OTHER_SHA })] }), repo: REPO, sha: SHA, pull: "7", label: "hawk-browser-flows" }),
    { kind: "skip", reason: "no open pull request has this commit as its head" });
});

test("pull requests without the label, drafts, closed ones and unknown commits are skipped quietly", async () => {
  const resolve = (pulls: Record<string, unknown>[]) => resolvePreviewPull({ github: fakeGitHub({ pulls }), repo: REPO, sha: SHA, pull: undefined, label: "hawk-browser-flows" });
  assert.deepEqual(await resolve([]), { kind: "skip", reason: "no open pull request has this commit as its head" });
  assert.deepEqual(await resolve([pullFor(7, { state: "closed" })]), { kind: "skip", reason: "no open pull request has this commit as its head" });
  assert.deepEqual(await resolve([pullFor(7, { labels: [] })]), { kind: "skip", reason: "the pull request does not have the hawk-browser-flows label" });
  assert.deepEqual(await resolve([pullFor(7, { draft: true })]), { kind: "skip", reason: "the pull request is a draft" });
  assert.deepEqual(await resolve([pullFor(9), pullFor(4)]), { kind: "run", number: 4 });
});

test("a labelled fork pull request is refused before any deployment is read", async () => {
  const github = fakeGitHub({ pulls: [pullFor(11, { fork: true })] });
  assert.deepEqual(await resolvePreviewPull({ github, repo: REPO, sha: SHA, pull: undefined, label: "hawk-browser-flows" }), { kind: "fork", number: 11 });
  assert.ok(github.calls.every((call) => !call.path.includes("/deployments")));
  const body = forkComment();
  assert.ok(body.startsWith(`${COMMENT_MARKER}\n### Code Hawk test run\n\n`));
  assert.ok(body.includes("Code Hawk does not run browser flows for pull requests from forks. The flows did not run."));
});

test("the newest matching deployment's latest status from an allowed creator decides the preview", async () => {
  const config = previewConfig(baseEnv);
  const github = fakeGitHub({
    deployments: [deployment(10), deployment(12), deployment(13, { environment: "Production", production: true }), deployment(14, { creator: "mallory" }),
      deployment(15, { environment: "Staging" })],
    statuses: {
      10: [status(2, "success", { url: "https://old.vercel.app" })],
      12: [status(5, "success", { url: "https://evil.example.test", creator: "mallory" }), status(4, "success"), status(3, "in_progress")],
      13: [status(6, "success", { url: "https://shop.vercel.app" })],
      14: [status(7, "success", { url: "https://mallory.vercel.app" })],
      15: [status(8, "success", { url: "https://staging.vercel.app" })],
    },
  });
  assert.deepEqual(await findPreview({ github, repo: REPO, sha: SHA, config }),
    { kind: "ready", origin: "https://shop-git-feature-acme.vercel.app", environment: "Preview", deploymentId: 12 });
  assert.ok(github.calls.some((call) => call.path === `/repos/acme/shop/deployments?sha=${SHA}&per_page=100&page=1`));
  assert.ok(github.calls.some((call) => call.path === "/repos/acme/shop/deployments/12/statuses?per_page=100"));
  assert.ok(github.calls.every((call) => call.method === "GET"));
});

test("no matching deployment is a missing preview, with a comment saying what was looked for", async () => {
  const config = previewConfig({ ...baseEnv, FLOWS_PREVIEW_ENVIRONMENTS: "Preview Preview*" });
  const lookup = await findPreview({ github: fakeGitHub({ deployments: [deployment(1, { environment: "Production", production: true })] }), repo: REPO, sha: SHA, config });
  assert.deepEqual(lookup, { kind: "missing" });
  const body = previewComment({ lookup, sha: SHA, config });
  assert.ok(body.startsWith(`${COMMENT_MARKER}\n### Code Hawk test run\n\n`));
  assert.ok(body.includes(`No successful preview deployment was found for \`${SHA.slice(0, 12)}\`. The flows did not run.`), body);
  assert.ok(body.includes("Code Hawk looks for a deployment of this commit in an environment matching `Preview`, `Preview*`, created by `vercel\\[bot\\]`."), body);
});

test("a failed or errored deployment is reported and never tested", async () => {
  const config = previewConfig(baseEnv);
  for (const state of ["failure", "error"]) {
    const lookup = await findPreview({ github: fakeGitHub({ deployments: [deployment(3)], statuses: { 3: [status(9, state), status(8, "in_progress")] } }), repo: REPO, sha: SHA, config });
    assert.deepEqual(lookup, { kind: "failed", state, environment: "Preview" });
    assert.ok(previewComment({ lookup, sha: SHA, config }).includes(`The preview deployment for \`${SHA.slice(0, 12)}\` in \`Preview\` reported ${state}. The flows did not run.`));
  }
});

test("queued, pending and in-progress statuses wait, and an inactive one counts as missing", async () => {
  const config = previewConfig(baseEnv);
  for (const state of ["queued", "pending", "in_progress"]) {
    const lookup = await findPreview({ github: fakeGitHub({ deployments: [deployment(3)], statuses: { 3: [status(9, state)] } }), repo: REPO, sha: SHA, config });
    assert.deepEqual(lookup, { kind: "pending", environment: "Preview" });
    assert.ok(previewComment({ lookup, sha: SHA, config }).includes(`The preview deployment for \`${SHA.slice(0, 12)}\` in \`Preview\` is not ready yet. The flows run when it reports success.`));
  }
  assert.deepEqual(await findPreview({ github: fakeGitHub({ deployments: [deployment(3)], statuses: { 3: [] } }), repo: REPO, sha: SHA, config }), { kind: "pending", environment: "Preview" });
  assert.deepEqual(await findPreview({ github: fakeGitHub({ deployments: [deployment(3)], statuses: { 3: [status(9, "inactive")] } }), repo: REPO, sha: SHA, config }), { kind: "missing" });
});

test("a success status with an address outside the allowlist is refused, never visited, and log urls are never used", async () => {
  const config = previewConfig(baseEnv);
  const lookup = await findPreview({ github: fakeGitHub({ deployments: [deployment(3)], statuses: { 3: [status(9, "success", { url: "https://attacker.example.test" })] } }), repo: REPO, sha: SHA, config });
  assert.deepEqual(lookup, { kind: "refused", environment: "Preview", reason: "the host attacker.example.test is not in preview-hosts" });
  assert.ok(previewComment({ lookup, sha: SHA, config }).includes(
    `The preview deployment for \`${SHA.slice(0, 12)}\` in \`Preview\` gave an address Code Hawk does not test: the host attacker.example.test is not in preview-hosts. The flows did not run.`));
  const noUrl = await findPreview({ github: fakeGitHub({ deployments: [deployment(3)], statuses: { 3: [status(9, "success", { url: "", log: "https://shop.vercel.app" })] } }), repo: REPO, sha: SHA, config });
  assert.deepEqual(noUrl, { kind: "refused", environment: "Preview", reason: "the deployment status has no environment_url" });
});

test("an explicit deployment id only tests that deployment", async () => {
  const github = fakeGitHub({ deployments: [deployment(3), deployment(4, { environment: "Production", production: true })], statuses: { 3: [status(9, "success")], 4: [status(10, "success")] } });
  const config = previewConfig({ ...baseEnv, FLOWS_DEPLOYMENT_ID: "4" });
  assert.deepEqual(await findPreview({ github, repo: REPO, sha: SHA, config }), { kind: "skip", reason: "the deployment is not a preview this workflow tests" });
  assert.ok(github.calls.some((call) => call.path === "/repos/acme/shop/deployments/4"));
  assert.ok(github.calls.every((call) => !call.path.startsWith("/repos/acme/shop/deployments?")));
  const own = previewConfig({ ...baseEnv, FLOWS_DEPLOYMENT_ID: "3" });
  assert.deepEqual(await findPreview({ github, repo: REPO, sha: SHA, config: own }),
    { kind: "ready", origin: "https://shop-git-feature-acme.vercel.app", environment: "Preview", deploymentId: 3 });
  const otherSha = fakeGitHub({ deployments: [deployment(5, { sha: OTHER_SHA })], statuses: { 5: [status(11, "success")] } });
  assert.deepEqual(await findPreview({ github: otherSha, repo: REPO, sha: SHA, config: previewConfig({ ...baseEnv, FLOWS_DEPLOYMENT_ID: "5" }) }),
    { kind: "skip", reason: "the deployment is not a preview this workflow tests" });
});

test("comment text from the deployment is cleaned before it reaches the pull request", () => {
  const config = previewConfig(baseEnv);
  const body = previewComment({ lookup: { kind: "failed", state: "failure", environment: "Preview `x` <!-- y --> @team" }, sha: SHA, config });
  assert.ok(!body.slice(COMMENT_MARKER.length).includes("<!--"));
  assert.ok(!body.includes("`x`"));
  assert.ok(!/(^|[^\w])@team/.test(body));
});

test("the readiness probe sends the bypass headers without following redirects and names an access refusal", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  await waitForPreview("https://shop.vercel.app", {
    headers: { "x-vercel-protection-bypass": BYPASS },
    fetch: async (url, init) => { seen.push({ url: String(url), init }); return { status: seen.length < 2 ? 503 : 200, body: null }; },
    sleep: async () => {},
  });
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.url, "https://shop.vercel.app/");
  assert.equal(seen[0]!.init.redirect, "manual");
  assert.deepEqual(seen[0]!.init.headers, { "x-vercel-protection-bypass": BYPASS });
  await assert.rejects(waitForPreview("https://shop.vercel.app", { headers: {}, attempts: 3, fetch: async () => ({ status: 401, body: null }), sleep: async () => {} }),
    { message: "the preview deployment refused access (HTTP 401). A protected preview needs preview-bypass and its secret" });
  await assert.rejects(waitForPreview("https://shop.vercel.app", { headers: {}, attempts: 3, fetch: async () => ({ status: 403, body: null }), sleep: async () => {} }),
    { message: "the preview deployment refused access (HTTP 403). A protected preview needs preview-bypass and its secret" });
  await assert.rejects(waitForPreview("https://shop.vercel.app", { headers: {}, attempts: 3, fetch: async () => { throw new Error(`boom ${BYPASS}`); }, sleep: async () => {} }),
    { message: "the preview deployment did not become ready" });
});


test("preview wait seconds default to 600 and accept only integers from 30 to 1800", () => {
  assert.equal(previewConfig(baseEnv).waitSeconds, 600);
  for (const value of ["30", "1800"]) assert.equal(previewConfig({ ...baseEnv, FLOWS_PREVIEW_WAIT_SECONDS: value }).waitSeconds, Number(value));
  for (const value of ["29", "1801", "1.5", "NaN", "-30"]) {
    assert.throws(() => previewConfig({ ...baseEnv, FLOWS_PREVIEW_WAIT_SECONDS: value }), { message: "FLOWS_PREVIEW_WAIT_SECONDS must be an integer from 30 to 1800" });
  }
});

test("Vercel bypass never requests a bypass cookie or puts the secret in the URL", () => {
  const bypass = previewConfig({ ...baseEnv, FLOWS_PREVIEW_BYPASS: "vercel", CODEHAWK_PREVIEW_BYPASS_SECRET: BYPASS }).bypass!;
  assert.equal(Object.hasOwn(bypass.headers, "x-vercel-set-bypass-cookie"), false);
  assert.deepEqual(Object.keys(bypass.headers), ["x-vercel-protection-bypass"]);
  assert.deepEqual(checkPreviewUrl("https://shop.vercel.app/?public=1", ["*.vercel.app"]), { ok: true, origin: "https://shop.vercel.app" });
});

test("a trailing-dot host cannot match an exact or wildcard host entry", () => {
  for (const hosts of [["shop.vercel.app"], ["*.vercel.app"]]) {
    assert.deepEqual(checkPreviewUrl("https://shop.vercel.app./", hosts), { ok: false, reason: "the host shop.vercel.app. is not in preview-hosts" });
  }
});


test("the readiness probe accepts a 200 from the preview origin", async () => {
  await waitForPreview("https://shop.vercel.app", {
    headers: {}, attempts: 1,
    fetch: async (url, init) => {
      assert.equal(String(url), "https://shop.vercel.app/");
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 200 });
    },
  });
});

for (const [status, location] of [
  [302, "https://login.cloudflareaccess.com/login"],
  [301, "https://shop.vercel.app/home"],
] as const) {
  test(`the readiness probe names a ${status} redirect as a blocker`, async () => {
    await assert.rejects(waitForPreview("https://shop.vercel.app", {
      headers: {}, attempts: 1,
      fetch: async (url, init) => {
        assert.equal(String(url), "https://shop.vercel.app/");
        assert.equal(init.redirect, "manual");
        return new Response(null, { status, headers: { location } });
      },
    }), { message: `The preview redirected (status ${status}). It may need its bypass secret, or the address points at a login page.` });
  });
}
