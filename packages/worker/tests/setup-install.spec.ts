// Contract tests for issue #16: the setup pull request opened on install. Every GitHub call is faked.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, captureLogs, sign } from "./helpers";
import { enqueueRepositories, nextQueueRun } from "./setup-queue-fake";

const SECRET = "test-webhook-secret";
const API = "https://api.github.com";
const RELEASE_SHA = "0123456789abcdef0123456789abcdef01234567";
const BASE_SHA = "b".repeat(40);
const BASE_TREE = "c".repeat(40);
const OWNER = "octo-org";

// The modules the contract creates. Loaded per test so each test fails on its own until they exist.
const files = () => import("../src/setup-install-files") as Promise<typeof import("../src/setup-install-files")>;
const setup = () => import("../src/setup-install") as Promise<typeof import("../src/setup-install")>;
// Shared with #18: one writer, one settings serialiser, one schema.
const writer = () => import("../../shared/src/setup-pr") as Promise<typeof import("../../shared/src/setup-pr")>;
const settingsFile = () => import("../../shared/src/settings-file") as Promise<typeof import("../../shared/src/settings-file")>;
const settingsSchema = () => import("../../shared/src/settings-schema") as Promise<typeof import("../../shared/src/settings-schema")>;

type Stub = DurableObjectStub<import("../src/setup-queue").SetupQueue>;
const queue = (name = "global"): Stub => (env as unknown as { SETUP_QUEUE: DurableObjectNamespace<import("../src/setup-queue").SetupQueue> })
  .SETUP_QUEUE.get((env as unknown as { SETUP_QUEUE: DurableObjectNamespace }).SETUP_QUEUE.idFromName(name)) as Stub;

async function rows(stub: Stub, sql: string, ...params: unknown[]) {
  return runInDurableObject(stub, async (_instance, state) => state.storage.sql.exec(sql, ...params).toArray());
}
async function clear(stub: Stub) {
  await runInDurableObject(stub, async (_instance, state) => {
    for (const table of ["setup_jobs", "setup_deliveries", "setup_done", "setup_installations", "setup_state", "setup_lists", "setup_history"]) state.storage.sql.exec(`DELETE FROM ${table}`);
    await state.storage.deleteAlarm();
  });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** By default every fetch is refused, so no test can reach a real network. */
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(599, { message: "network disabled in tests" }));
});
afterEach(() => vi.restoreAllMocks());

type RepoFake = {
  id?: number; name?: string; archived?: boolean; disabled?: boolean; fork?: boolean; defaultBranch?: string; empty?: boolean;
  files?: Record<string, string>; openSetupPull?: boolean; branchExists?: boolean;
  /** GitHub refuses a ref whose commit adds a workflow file (organisation policy or ruleset). */
  refusesWorkflow?: boolean;
  /** The installation has not granted workflows write: a mint that asks for it is 422. */
  workflowsNotGranted?: boolean;
  repoStatus?: number; repoId?: number;
  respond?: (method: string, path: string) => Response | undefined;
};
type Recorded = { method: string; path: string; auth: string | null; body: unknown; signal: boolean };

function fakeSetupGithub(repo: RepoFake = {}) {
  const name = repo.name ?? "widgets";
  const full = `${OWNER}/${name}`;
  const id = repo.id ?? 4201;
  const branch = repo.defaultBranch ?? "main";
  const calls: Recorded[] = [];
  const tokens: { token: string; body: { repository_ids?: number[]; repositories?: string[]; permissions?: Record<string, string> } }[] = [];
  const revoked: string[] = [];
  const trees: { sha: string; body: { base_tree: string; tree: { path: string; mode: string; type: string; content: string }[] } }[] = [];
  const commits: { sha: string; body: Record<string, unknown> }[] = [];
  const refs: { ref: string; sha: string }[] = [];
  const pulls: Record<string, unknown>[] = [];
  const deletedRefs: string[] = [];
  let n = 0;
  const sha = () => (++n).toString(16).padStart(40, "e");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const method = req.method;
    const text = method === "GET" || method === "DELETE" ? "" : await req.text();
    const body = text ? JSON.parse(text) : null;
    const path = url.pathname + url.search;
    calls.push({ method, path, auth: req.headers.get("authorization"), body, signal: init?.signal instanceof AbortSignal });
    if (url.origin !== API) return json(404, { message: "Not Found" });
    if (req.headers.get("x-github-api-version") !== "2022-11-28" || !req.headers.get("user-agent")) return json(400, { message: "headers" });
    const custom = repo.respond?.(method, url.pathname);
    if (custom) return custom;
    const auth = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
      if (!auth.startsWith("ey")) return json(401, { message: "Bad credentials" });
      if (repo.workflowsNotGranted && body.permissions?.workflows) return json(422, { message: "The permissions requested are not granted to this installation." });
      const token = `ghs_setup${crypto.randomUUID().replace(/-/g, "")}`;
      tokens.push({ token, body });
      return json(201, { token, expires_at: "2026-11-23T10:00:00Z" });
    }
    const live = tokens.some((t) => t.token === auth) && !revoked.includes(auth);
    if (method === "DELETE" && url.pathname === "/installation/token") {
      if (!tokens.some((t) => t.token === auth)) return json(401, { message: "Bad credentials" });
      revoked.push(auth);
      return new Response(null, { status: 204 });
    }
    if (!live) return json(401, { message: "Bad credentials" });
    const prefix = `/repos/${full}`;
    if (method === "GET" && url.pathname === prefix) {
      if (repo.repoStatus) return json(repo.repoStatus, { message: "Not Found" });
      return json(200, { id: repo.repoId ?? id, full_name: full, owner: { login: OWNER }, archived: !!repo.archived, disabled: !!repo.disabled,
        fork: !!repo.fork, default_branch: branch, private: false });
    }
    if (method === "GET" && url.pathname === `${prefix}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`) {
      return repo.empty ? json(409, { message: "Git Repository is empty." }) : json(200, { ref: `refs/heads/${branch}`, object: { sha: BASE_SHA, type: "commit" } });
    }
    if (method === "GET" && url.pathname === `${prefix}/git/ref/heads/codehawk/setup`) {
      return repo.branchExists ? json(200, { ref: "refs/heads/codehawk/setup", object: { sha: "f".repeat(40), type: "commit" } }) : json(404, { message: "Not Found" });
    }
    // A leftover branch in these fixtures carries commits of its own, so it is still refused.
    if (method === "GET" && url.pathname.startsWith(`${prefix}/compare/`)) return json(200, { ahead_by: 1, status: "diverged" });
    if (method === "GET" && url.pathname.startsWith(`${prefix}/contents/`)) {
      const file = decodeURIComponent(url.pathname.slice(`${prefix}/contents/`.length));
      if (url.searchParams.get("ref") !== branch) return json(400, { message: "wrong ref" });
      const content = repo.files?.[file];
      return content === undefined ? json(404, { message: "Not Found" }) : json(200, { type: "file", encoding: "base64", content: btoa(content), size: content.length });
    }
    if (method === "GET" && url.pathname === `${prefix}/pulls`) {
      if (url.searchParams.get("state") !== "open" || url.searchParams.get("head") !== `${OWNER}:codehawk/setup`) return json(400, { message: "query" });
      return json(200, repo.openSetupPull ? [{ number: 7, state: "open", html_url: `https://github.com/${full}/pull/7`,
        head: { ref: "codehawk/setup", sha: "d".repeat(40), repo: { full_name: full } }, base: { ref: branch } }] : []);
    }
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${BASE_SHA}`) return json(200, { sha: BASE_SHA, tree: { sha: BASE_TREE } });
    if (method === "POST" && url.pathname === `${prefix}/git/trees`) {
      const s = sha();
      trees.push({ sha: s, body });
      return json(201, { sha: s });
    }
    if (method === "POST" && url.pathname === `${prefix}/git/commits`) {
      const s = sha();
      commits.push({ sha: s, body });
      return json(201, { sha: s });
    }
    if (method === "POST" && url.pathname === `${prefix}/git/refs`) {
      const commit = commits.find((c) => c.sha === body.sha);
      const tree = trees.find((t) => t.sha === commit?.body.tree);
      if (repo.refusesWorkflow && tree?.body.tree.some((e) => e.path.startsWith(".github/workflows/"))) {
        return json(422, { message: "refusing to allow a GitHub App to create or update workflow `.github/workflows/codehawk.yml` without `workflows` permission" });
      }
      refs.push(body);
      return json(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (method === "POST" && url.pathname === `${prefix}/pulls`) {
      pulls.push(body);
      return json(201, { number: 12, html_url: `https://github.com/${full}/pull/12` });
    }
    if (method === "DELETE" && url.pathname === `${prefix}/git/refs/heads/codehawk/setup`) {
      deletedRefs.push("codehawk/setup");
      return new Response(null, { status: 204 });
    }
    return json(404, { message: "Not Found" });
  });
  const contentWrites = () => calls.filter((c) => c.method === "POST" && !c.path.includes("/access_tokens"));
  return { calls, tokens, revoked, trees, commits, refs, pulls, deletedRefs, contentWrites, full, id, branch };
}

const job = (overrides: Partial<{ installationId: number; repositoryId: number; fullName: string; attempts: number }> = {}) =>
  ({ installationId: 9100, repositoryId: 4201, fullName: `${OWNER}/widgets`, attempts: 0, ...overrides });
const nowSeconds = () => Math.floor(Date.now() / 1000);

const EXPECTED_WORKFLOW = `# Added by the Code Hawk setup pull request. Edit it like any other workflow.
# Provider, model and spend caps live in .github/codehawk.json on the default branch.
# Keys are Actions secrets: CODEHAWK_OPENAI_API_KEY, CODEHAWK_ANTHROPIC_API_KEY, CODEHAWK_GOOGLE_API_KEY or CODEHAWK_GATEWAY_TOKEN.
name: Code Hawk

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review_comment:
    types: [created]
  issue_comment: # zizmor: ignore[dangerous-triggers] comment jobs check write access and never check out pull request code
    types: [created]

permissions: {}

jobs:
  scan:
    if: github.event_name == 'pull_request' && !github.event.pull_request.draft
    concurrency:
      group: codehawk-scan-\${{ github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      contents: read
      id-token: write
    uses: bts-io/codehawk/.github/workflows/pr-scan.yml@${RELEASE_SHA} # codehawk v1.0.0

  review:
    if: github.event_name == 'pull_request'
    concurrency:
      group: codehawk-review-\${{ github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      contents: read
      pull-requests: read
      id-token: write
    uses: bts-io/codehawk/.github/workflows/pr-review.yml@${RELEASE_SHA} # codehawk v1.0.0
    secrets:
      CODEHAWK_OPENAI_API_KEY: \${{ secrets.CODEHAWK_OPENAI_API_KEY }}
      CODEHAWK_ANTHROPIC_API_KEY: \${{ secrets.CODEHAWK_ANTHROPIC_API_KEY }}
      CODEHAWK_GOOGLE_API_KEY: \${{ secrets.CODEHAWK_GOOGLE_API_KEY }}
      CODEHAWK_GATEWAY_TOKEN: \${{ secrets.CODEHAWK_GATEWAY_TOKEN }}

  reply:
    if: github.event_name == 'pull_request_review_comment' || (github.event_name == 'issue_comment' && github.event.issue.pull_request)
    permissions:
      contents: read
      pull-requests: read
      id-token: write
    uses: bts-io/codehawk/.github/workflows/pr-review.yml@${RELEASE_SHA} # codehawk v1.0.0
    secrets:
      CODEHAWK_OPENAI_API_KEY: \${{ secrets.CODEHAWK_OPENAI_API_KEY }}
      CODEHAWK_ANTHROPIC_API_KEY: \${{ secrets.CODEHAWK_ANTHROPIC_API_KEY }}
      CODEHAWK_GOOGLE_API_KEY: \${{ secrets.CODEHAWK_GOOGLE_API_KEY }}
      CODEHAWK_GATEWAY_TOKEN: \${{ secrets.CODEHAWK_GATEWAY_TOKEN }}

  settings:
    if: github.event_name == 'issue_comment'
    permissions:
      id-token: write
    uses: bts-io/codehawk/.github/workflows/settings-command.yml@${RELEASE_SHA} # codehawk v1.0.0

  # Fix requests run once the repository sets CODEHAWK_TEST_IMAGE and fix_issues.test_commands.
  fix:
    if: >-
      vars.CODEHAWK_TEST_IMAGE != '' && github.event.comment.user.type != 'Bot' &&
      (github.event_name == 'pull_request_review_comment' || (github.event_name == 'issue_comment' && github.event.issue.pull_request))
    permissions:
      contents: read
      pull-requests: read
      issues: read
      checks: read
      actions: read
      id-token: write
    uses: bts-io/codehawk/.github/workflows/fix-request.yml@${RELEASE_SHA} # codehawk v1.0.0
    with:
      bot_login: codehawk-app[bot]
      test_image: \${{ vars.CODEHAWK_TEST_IMAGE }}
    secrets:
      CODEHAWK_OPENAI_API_KEY: \${{ secrets.CODEHAWK_OPENAI_API_KEY }}
      CODEHAWK_ANTHROPIC_API_KEY: \${{ secrets.CODEHAWK_ANTHROPIC_API_KEY }}
      CODEHAWK_GOOGLE_API_KEY: \${{ secrets.CODEHAWK_GOOGLE_API_KEY }}
      CODEHAWK_GATEWAY_TOKEN: \${{ secrets.CODEHAWK_GATEWAY_TOKEN }}
`;

const EXPECTED_SETTINGS = `{
  "_comment": "Code Hawk settings. Pick openai, anthropic, google or cloudflare and a model, add the matching key secret, then merge. Other OpenAI-compatible endpoints: edit the file by hand, see docs/configuration.md. Reference: https://codehawk.app/docs/reference/config/",
  "provider": "openai",
  "model": "your-model-id",
  "caps": {
    "pr_review": 1,
    "pr_reply": 0.1
  }
}
`;

describe("setup files", () => {
  it("currentRelease is the highest semver tag in CODEHAWK_RELEASES, compared numerically", async () => {
    const { currentRelease } = await files();
    expect(currentRelease({})).toBeNull();
    expect(currentRelease({ "v1.2.0": "a".repeat(40), "v1.10.0": "b".repeat(40), "v1.9.9": "c".repeat(40) })).toEqual({ tag: "v1.10.0", sha: "b".repeat(40) });
  });

  it("the caller workflow is exactly the template: pinned release, id-token write, all four key secrets, no repository strings", async () => {
    const { callerWorkflow, SETUP_WORKFLOW_PATH } = await files();
    expect(SETUP_WORKFLOW_PATH).toBe(".github/workflows/codehawk.yml");
    const text = callerWorkflow({ workflowRepository: "bts-io/codehawk", release: { tag: "v1.0.0", sha: RELEASE_SHA } });
    expect(text).toBe(EXPECTED_WORKFLOW);
    expect(text).not.toMatch(/[–—]/);
  });

  it("refuses to render with a workflow repository, tag or sha outside their formats", async () => {
    const { callerWorkflow } = await files();
    for (const bad of [
      { workflowRepository: "bts-io/codehawk\nevil: 1", release: { tag: "v1.0.0", sha: RELEASE_SHA } },
      { workflowRepository: "bts-io/codehawk", release: { tag: "v1.0.0 # x", sha: RELEASE_SHA } },
      { workflowRepository: "bts-io/codehawk", release: { tag: "v1.0.0", sha: "main" } },
    ]) expect(() => callerWorkflow(bad)).toThrow();
  });

  it("the starter settings are the placeholder provider and model with the decided caps, written by the shared serialiser", async () => {
    const { starterSettings } = await files();
    const { SETTINGS_PATH, serializeSettings } = await settingsFile();
    const { SettingsSchema } = await settingsSchema();
    expect(SETTINGS_PATH).toBe(".github/codehawk.json");
    expect(starterSettings()).toBe(EXPECTED_SETTINGS);
    expect(serializeSettings(JSON.parse(EXPECTED_SETTINGS))).toBe(EXPECTED_SETTINGS);
    const { _comment, ...managed } = JSON.parse(starterSettings());
    expect(typeof _comment).toBe("string");
    expect(managed).toEqual({ provider: "openai", model: "your-model-id", caps: { pr_review: 1, pr_reply: 0.1 } });
    expect(SettingsSchema.safeParse(managed).success).toBe(true);
  });

  it("names, branch and messages are fixed, branch and title from the shared writer", async () => {
    const f = await files();
    const w = await writer();
    expect(w.SETUP_BRANCH).toBe("codehawk/setup");
    expect(w.SETUP_PULL_TITLE).toBe("Set up Code Hawk");
    expect(f.SETUP_COMMIT_MESSAGE).toBe("chore(codehawk): add the Code Hawk workflow and settings");
    expect(f.SETUP_SETTINGS_ONLY_COMMIT_MESSAGE).toBe("chore(codehawk): add the Code Hawk settings");
    for (const m of [f.SETUP_COMMIT_MESSAGE, f.SETUP_SETTINGS_ONLY_COMMIT_MESSAGE]) expect(m).not.toMatch(/skip ci|ci skip/i);
  });

  it("the description walks through provider and model, the key secret, then merge", async () => {
    const { setupBody } = await files();
    const body = setupBody({ variant: "included", release: { tag: "v1.0.0", sha: RELEASE_SHA }, workflow: EXPECTED_WORKFLOW });
    expect(body).toContain("## Three steps");
    expect(body).toContain("Other OpenAI-compatible endpoints: edit the file by hand, see docs/configuration.md");
    expect(body.indexOf("1. **Pick a provider and model.**")).toBeGreaterThan(-1);
    expect(body.indexOf("2. **Add the key secret.**")).toBeGreaterThan(body.indexOf("1. **Pick"));
    expect(body.indexOf("3. **Merge.**")).toBeGreaterThan(body.indexOf("2. **Add"));
    for (const secret of ["CODEHAWK_OPENAI_API_KEY", "CODEHAWK_ANTHROPIC_API_KEY", "CODEHAWK_GOOGLE_API_KEY", "CODEHAWK_GATEWAY_TOKEN"]) expect(body).toContain(secret);
    expect(body).toContain("1 USD per PR review and 0.10 USD per reply");
    expect(body).toContain("v1.0.0");
    expect(body).toContain("runs the PR scan, the PR review, review replies, settings commands and fix requests from Code Hawk v1.0.0.");
    expect(body).toContain("## Fix requests (optional)");
    expect(body).toContain("CODEHAWK_TEST_IMAGE");
    expect(body).toContain("Weekly review needs a second model to file findings.");
    expect(body).toContain("[`jobs.weekly_confirm`](https://codehawk.app/docs/reference/config/)");
    expect(body).toContain("Settings reference: https://codehawk.app/docs/reference/config/");
    expect(body).not.toContain("```yaml");
    expect(body).not.toMatch(/[–—;]/);
  });

  it("the settings-only description carries the workflow file to add by hand", async () => {
    const { setupBody } = await files();
    const body = setupBody({ variant: "settings_only", release: { tag: "v1.0.0", sha: RELEASE_SHA }, workflow: EXPECTED_WORKFLOW });
    expect(body).toContain("GitHub did not let the Code Hawk App add a workflow file to this repository");
    expect(body).toContain(`\`\`\`yaml\n${EXPECTED_WORKFLOW}\`\`\``);
    expect(body).toContain("`.github/workflows/codehawk.yml`");
    expect(body).not.toMatch(/[–—;]/);
  });
});

describe("setupRepository: one repository per run", () => {
  it("opens the setup pull request with a repository-scoped token it revokes, and logs nothing identifying", async () => {
    const gh = fakeSetupGithub();
    const logs = captureLogs();
    const { setupRepository } = await setup();
    const result = await setupRepository(env, job(), nowSeconds());
    expect(result).toEqual({ outcome: "opened" });
    expect(gh.tokens).toHaveLength(1);
    expect(gh.tokens[0]!.body).toEqual({ repository_ids: [4201], permissions: { contents: "write", pull_requests: "write", workflows: "write" } });
    expect(gh.revoked).toEqual([gh.tokens[0]!.token]);
    expect(gh.calls.every((c) => c.signal)).toBe(true);
    expect(gh.trees).toHaveLength(1);
    expect(gh.trees[0]!.body).toEqual({ base_tree: BASE_TREE, tree: [
      { path: ".github/workflows/codehawk.yml", mode: "100644", type: "blob", content: EXPECTED_WORKFLOW },
      { path: ".github/codehawk.json", mode: "100644", type: "blob", content: EXPECTED_SETTINGS },
    ] });
    expect(gh.commits[0]!.body).toEqual({ message: "chore(codehawk): add the Code Hawk workflow and settings", tree: gh.trees[0]!.sha, parents: [BASE_SHA] });
    expect(gh.refs).toEqual([{ ref: "refs/heads/codehawk/setup", sha: gh.commits[0]!.sha }]);
    const { setupBody } = await files();
    expect(gh.pulls).toEqual([{ title: "Set up Code Hawk", head: "codehawk/setup", base: "main", maintainer_can_modify: false,
      body: setupBody({ variant: "included", release: { tag: "v1.0.0", sha: RELEASE_SHA }, workflow: EXPECTED_WORKFLOW }) }]);
    // The last call is the revocation, after the pull request.
    expect(gh.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/installation/token" });
    expect(gh.calls.length).toBeLessThanOrEqual(18);
    for (const line of logs.text()) {
      expect(line).not.toContain("widgets");
      expect(line).not.toContain("ghs_");
    }
  });

  it("uses a nested default branch name for the base, encoded in paths", async () => {
    const gh = fakeSetupGithub({ defaultBranch: "release/2026" });
    const { setupRepository } = await setup();
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "opened" });
    expect(gh.pulls[0]).toMatchObject({ base: "release/2026" });
    expect(gh.calls.some((c) => c.path === `/repos/${OWNER}/widgets/contents/.github/codehawk.json?ref=release%2F2026`)).toBe(true);
  });

  const skips: [string, RepoFake, string][] = [
    ["archived", { archived: true }, "archived"],
    ["disabled", { disabled: true }, "disabled"],
    ["a fork", { fork: true }, "fork"],
    ["empty", { empty: true }, "empty"],
    ["already configured", { files: { ".github/codehawk.json": "{}" } }, "configured"],
    ["already offered an open setup pull request", { openSetupPull: true }, "pr_open"],
    ["holding a codehawk/setup branch", { branchExists: true }, "branch_exists"],
    ["renamed or replaced under the same name", { repoId: 999 }, "unavailable"],
    ["gone", { repoStatus: 404 }, "unavailable"],
    ["redirected", { repoStatus: 301 }, "unavailable"],
    ["forbidden", { repoStatus: 403 }, "unavailable"],
  ];
  for (const [label, fake, outcome] of skips) {
    it(`skips a repository that is ${label} without writing anything, and revokes the token`, async () => {
      const gh = fakeSetupGithub(fake);
      const { setupRepository } = await setup();
      expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome });
      expect(gh.contentWrites()).toEqual([]);
      expect(gh.revoked).toEqual(gh.tokens.map((t) => t.token));
    });
  }

  for (const branch of ["main\n  evil: true", "a..b", "x\u0000y", "has space", "ends.lock", "-x".padEnd(300, "x"), "@{u}", "back\\slash"]) {
    it(`refuses an unsafe default branch name ${JSON.stringify(branch.slice(0, 20))} without writing anything`, async () => {
      const gh = fakeSetupGithub({ defaultBranch: branch });
      const { setupRepository } = await setup();
      expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "invalid_branch" });
      expect(gh.contentWrites()).toEqual([]);
      expect(gh.revoked).toHaveLength(1);
    });
  }

  it("refuses a malformed repository name before any GitHub call", async () => {
    const { setupRepository } = await setup();
    const fetchSpy = vi.mocked(globalThis.fetch);
    for (const fullName of ["octo-org/../x", "octo-org/a/b", "octo-org", "octo org/x", "octo-org/x?y", "octo-org/.."]) {
      expect(await setupRepository(env, job({ fullName }), nowSeconds()), fullName).toEqual({ outcome: "invalid_name" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a denied id that contains the installation id does not deny it", async () => {
    fakeSetupGithub();
    const { setupRepository } = await setup();
    expect(await setupRepository({ ...env, CODEHAWK_DENIED_INSTALLATIONS: [19100] }, job(), nowSeconds())).toEqual({ outcome: "opened" });
  });

  it("a malformed deny list containing the installation id fails readiness before denial", async () => {
    const { setupRepository } = await setup();
    const bindings = { ...env, CODEHAWK_DENIED_INSTALLATIONS: "19100" } as unknown as Env;
    expect(await setupRepository(bindings, job(), nowSeconds())).toEqual({ outcome: "retry" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an installation on CODEHAWK_DENIED_INSTALLATIONS gets nothing and no token", async () => {
    const { setupRepository } = await setup();
    const fetchSpy = vi.mocked(globalThis.fetch);
    expect(await setupRepository({ ...env, CODEHAWK_DENIED_INSTALLATIONS: [9100] }, job(), nowSeconds())).toEqual({ outcome: "installation_denied" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to the settings file alone when GitHub refuses the workflow file", async () => {
    const gh = fakeSetupGithub({ refusesWorkflow: true });
    const { setupRepository } = await setup();
    const { setupBody } = await files();
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "opened_settings_only" });
    expect(gh.trees).toHaveLength(2);
    expect(gh.trees[1]!.body.tree).toEqual([{ path: ".github/codehawk.json", mode: "100644", type: "blob", content: EXPECTED_SETTINGS }]);
    expect(gh.commits[1]!.body.message).toBe("chore(codehawk): add the Code Hawk settings");
    expect(gh.refs).toEqual([{ ref: "refs/heads/codehawk/setup", sha: gh.commits[1]!.sha }]);
    expect(gh.pulls[0]!.body).toBe(setupBody({ variant: "settings_only", release: { tag: "v1.0.0", sha: RELEASE_SHA }, workflow: EXPECTED_WORKFLOW }));
    expect(gh.revoked).toHaveLength(1);
  });

  it("falls back to the settings file alone when the installation has not granted workflows write", async () => {
    const gh = fakeSetupGithub({ workflowsNotGranted: true });
    const { setupRepository } = await setup();
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "opened_settings_only" });
    expect(gh.tokens.map((t) => t.body.permissions)).toEqual([{ contents: "write", pull_requests: "write" }]);
    expect(gh.trees).toHaveLength(1);
    expect(gh.trees[0]!.body.tree.map((e) => e.path)).toEqual([".github/codehawk.json"]);
  });

  it("a branch that appears between the check and the write is branch_exists, not a fallback", async () => {
    const gh = fakeSetupGithub({ respond: (method, path) => method === "POST" && path.endsWith("/git/refs") ? json(422, { message: "Reference already exists" }) : undefined });
    const { setupRepository } = await setup();
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "branch_exists" });
    expect(gh.trees).toHaveLength(1);
    expect(gh.pulls).toHaveLength(0);
  });

  it("a refused settings-only branch too is refused", async () => {
    fakeSetupGithub({ respond: (method, path) => method === "POST" && path.endsWith("/git/refs") ? json(409, { message: "Repository rule violations found" }) : undefined });
    const { setupRepository } = await setup();
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "refused" });
  });

  for (const status of [502, 422]) {
    it(`a pull request GitHub answers ${status} deletes the branch this run created and asks for a retry`, async () => {
      const gh = fakeSetupGithub({ respond: (method, path) => method === "POST" && path.endsWith("/pulls") ? json(status, { message: "no" }) : undefined });
      const { setupRepository } = await setup();
      expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "retry" });
      expect(gh.deletedRefs).toEqual(["codehawk/setup"]);
      expect(gh.revoked).toHaveLength(1);
    });
  }

  it("never adds a commit to an open setup pull request someone may be editing", async () => {
    const gh = fakeSetupGithub({ openSetupPull: true });
    const { setupRepository } = await setup();
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "pr_open" });
    expect(gh.calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(gh.contentWrites()).toEqual([]);
  });

  it("the shared writer in create-only mode reports an open setup pull request instead of updating it", async () => {
    const gh = fakeSetupGithub({ openSetupPull: true });
    const { upsertSetupPullRequest } = await writer();
    const token = (await (await fetch(`${API}/app/installations/9100/access_tokens`, { method: "POST", headers: { authorization: "Bearer eyJ", "x-github-api-version": "2022-11-28", "user-agent": "t" },
      body: JSON.stringify({ repository_ids: [4201], permissions: { contents: "write", pull_requests: "write" } }) })).json() as { token: string }).token;
    const result = await upsertSetupPullRequest({ api: API, token }, { repository: gh.full, defaultBranch: "main", createOnly: true,
      files: [{ path: ".github/codehawk.json", content: EXPECTED_SETTINGS }], commitMessage: "chore(codehawk): add the Code Hawk settings", body: "Body" });
    expect(result).toEqual({ ok: false, error: "setup_pull_open" });
    expect(gh.contentWrites()).toEqual([]);
  });

  it("a secondary rate limit with retry-after returns rate_limited with that wait and revokes", async () => {
    const gh = fakeSetupGithub({ respond: (method, path) => method === "POST" && path.endsWith("/git/trees")
      ? json(403, { message: "You have exceeded a secondary rate limit." }, { "retry-after": "120" }) : undefined });
    const { setupRepository } = await setup();
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "rate_limited", retryAfter: 120 });
    expect(gh.revoked).toHaveLength(1);
  });

  it("x-ratelimit-remaining 0 waits until x-ratelimit-reset, and a bare 429 waits a minute doubled per attempt", async () => {
    const now = nowSeconds();
    fakeSetupGithub({ respond: (method, path) => method === "GET" && path === `/repos/${OWNER}/widgets`
      ? json(403, { message: "rate" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now + 300) }) : undefined });
    const { setupRepository } = await setup();
    expect(await setupRepository(env, job(), now)).toEqual({ outcome: "rate_limited", retryAfter: 300 });
    vi.restoreAllMocks();
    fakeSetupGithub({ respond: (method, path) => method === "GET" && path === `/repos/${OWNER}/widgets` ? json(429, { message: "slow down" }) : undefined });
    expect(await setupRepository(env, job({ attempts: 2 }), now)).toEqual({ outcome: "rate_limited", retryAfter: 240 });
  });

  it("a 5xx or a network failure is retry, and the token is still revoked", async () => {
    const gh = fakeSetupGithub({ respond: (method, path) => method === "GET" && path === `/repos/${OWNER}/widgets` ? json(503, { message: "down" }) : undefined });
    const { setupRepository } = await setup();
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "retry" });
    expect(gh.revoked).toHaveLength(1);
    vi.restoreAllMocks();
    const gh2 = fakeSetupGithub({ respond: (method, path) => { if (method === "POST" && path.endsWith("/git/commits")) throw new TypeError("network"); return undefined; } });
    expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "retry" });
    expect(gh2.revoked).toHaveLength(1);
  });

  it("a mint refused with 403 or 404 is not_installed", async () => {
    for (const status of [403, 404]) {
      vi.restoreAllMocks();
      fakeSetupGithub({ respond: (method, path) => method === "POST" && path.endsWith("/access_tokens") ? json(status, { message: "x" }) : undefined });
      const { setupRepository } = await setup();
      expect(await setupRepository(env, job(), nowSeconds())).toEqual({ outcome: "not_installed" });
    }
  });

  it("setupReadiness: paused, unconfigured or without a release, nothing runs", async () => {
    const { setupReadiness } = await setup();
    expect(setupReadiness(env)).toMatchObject({ ok: true, release: { tag: "v1.0.0", sha: RELEASE_SHA }, workflowRepository: "bts-io/codehawk" });
    expect(setupReadiness({ ...env, CODEHAWK_DISABLED: "1" })).toEqual({ ok: false, reason: "paused" });
    expect(setupReadiness({ ...env, CODEHAWK_RELEASES: {} })).toEqual({ ok: false, reason: "no_release" });
    expect(setupReadiness({ ...env, CODEHAWK_APP_PRIVATE_KEY: undefined })).toEqual({ ok: false, reason: "not_configured" });
  });
});

describe("SetupQueue Durable Object", () => {
  const repos = (from: number, count: number, owner = OWNER) => Array.from({ length: count }, (_, i) => ({ id: from + i, fullName: `${owner}/repo-${from + i}` }));

  it("enqueue stores jobs, answers counts and schedules the first run five seconds out", async () => {
    const stub = queue("enqueue-basic");
    await clear(stub);
    const now = nowSeconds();
    const result = await enqueueRepositories(stub, { delivery: "d-1", installationId: 1, repositories: repos(100, 3), now }, async () => {
      expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).toBe((now + 5) * 1000);
    });
    expect(result).toEqual({ duplicate: false, queued: 1, skipped: {} });
    expect(await rows(stub, "SELECT repository_id, installation_id, full_name, attempts FROM setup_jobs ORDER BY repository_id")).toEqual(
      repos(100, 3).map((r) => ({ repository_id: r.id, installation_id: 1, full_name: r.fullName, attempts: 0 })));
  });

  it("a redelivered webhook (same delivery id) queues nothing", async () => {
    const stub = queue("enqueue-redelivery");
    await clear(stub);
    const now = nowSeconds();
    await enqueueRepositories(stub, { delivery: "d-2", installationId: 1, repositories: repos(200, 2), now });
    await rows(stub, "DELETE FROM setup_jobs");
    expect(await enqueueRepositories(stub, { delivery: "d-2", installationId: 1, repositories: repos(200, 2), now })).toEqual({ duplicate: true, queued: 0, skipped: {} });
    expect(await rows(stub, "SELECT * FROM setup_jobs")).toEqual([]);
  });

  it("a repository already queued or set up in the last 24 hours is not queued again", async () => {
    const stub = queue("enqueue-cooldown");
    await clear(stub);
    const now = nowSeconds();
    await enqueueRepositories(stub, { delivery: "d-3", installationId: 1, repositories: repos(300, 1), now });
    await rows(stub, "INSERT INTO setup_done (repository_id, finished_at) VALUES (?, ?)", 301, now - 3600);
    await enqueueRepositories(stub, { delivery: "d-4", installationId: 1, repositories: repos(300, 2), now });
    expect(await rows(stub, "SELECT repository_id FROM setup_jobs")).toEqual([{ repository_id: 300 }]);
    await rows(stub, "UPDATE setup_done SET finished_at = ? WHERE repository_id = 301", now - 86_400);
    expect(await enqueueRepositories(stub, { delivery: "d-5", installationId: 1, repositories: repos(301, 1), now })).toMatchObject({ queued: 1 });
    expect(await rows(stub, "SELECT repository_id FROM setup_jobs ORDER BY repository_id")).toEqual([{ repository_id: 300 }, { repository_id: 301 }]);
  });

  it("malformed names are skipped as invalid_name", async () => {
    const stub = queue("enqueue-names");
    await clear(stub);
    const result = await enqueueRepositories(stub, { delivery: "d-6", installationId: 1, now: nowSeconds(),
      repositories: [{ id: 1, fullName: "octo-org/../x" }, { id: 2, fullName: "a/b/c" }, { id: 3, fullName: "ok/fine" }] });
    expect(result).toEqual({ duplicate: false, queued: 1, skipped: {} });
    expect(await rows(stub, "SELECT repository_id FROM setup_jobs")).toEqual([{ repository_id: 3 }]);
  });

  it("caps pending work at 2000 per installation and 10000 overall", async () => {
    const stub = queue("enqueue-caps");
    await clear(stub);
    const now = nowSeconds();
    await enqueueRepositories(stub, { delivery: "d-7", installationId: 1, repositories: repos(10_000, 2001), now });
    expect(await rows(stub, "SELECT COUNT(*) AS n FROM setup_jobs WHERE installation_id = 1")).toEqual([{ n: 2000 }]);
    await runInDurableObject(stub, async (_i, state) => {
      for (let i = 0; i < 8000; i++) state.storage.sql.exec("INSERT INTO setup_jobs (repository_id, installation_id, full_name, enqueued_at, next_at, attempts) VALUES (?, ?, ?, ?, ?, 0)", 100_000 + i, 2 + (i % 8), `x/r${i}`, now, now);
    });
    await enqueueRepositories(stub, { delivery: "d-8", installationId: 50, repositories: repos(500_000, 1), now });
    expect(await rows(stub, "SELECT COUNT(*) AS n FROM setup_jobs")).toEqual([{ n: 10000 }]);
    expect(await rows(stub, "SELECT * FROM setup_jobs WHERE repository_id = 500000")).toEqual([]);
  });

  it("cancel removes an installation's pending jobs, or only the named repositories", async () => {
    const stub = queue("cancel");
    await clear(stub);
    const now = nowSeconds();
    await enqueueRepositories(stub, { delivery: "d-9", installationId: 1, repositories: repos(400, 3), now });
    await enqueueRepositories(stub, { delivery: "d-10", installationId: 2, repositories: repos(500, 2), now });
    expect(await stub.cancel({ installationId: 1, repositoryIds: [401] })).toBe(1);
    expect(await stub.cancel({ installationId: 2 })).toBe(2);
    expect((await rows(stub, "SELECT repository_id FROM setup_jobs ORDER BY repository_id")).map((r) => r.repository_id)).toEqual([400, 402]);
  });

  it("each alarm sets up one repository, then waits 60 seconds before the next", async () => {
    const stub = queue("alarm-pacing");
    await clear(stub);
    const gh = fakeSetupGithub({ id: 600, name: "repo-600" });
    await enqueueRepositories(stub, { delivery: "d-11", installationId: 1, repositories: repos(600, 2), now: nowSeconds() });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(gh.pulls).toHaveLength(1);
    expect(gh.tokens).toHaveLength(1);
    expect((await rows(stub, "SELECT repository_id FROM setup_jobs")).map((r) => r.repository_id)).toEqual([601]);
    expect(await rows(stub, "SELECT repository_id FROM setup_done")).toEqual([{ repository_id: 600 }]);
    const alarm = (await runInDurableObject(stub, (_i, state) => state.storage.getAlarm()))!;
    expect(alarm).toBeGreaterThanOrEqual((nowSeconds() + 59) * 1000);
  });

  it("serves installations in turn, so one large install cannot starve another", async () => {
    const stub = queue("alarm-fairness");
    await clear(stub);
    // Every mint is refused, so each run ends as not_installed (terminal) and consumes exactly one job in serving order.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(404, { message: "Not Found" }));
    const now = nowSeconds();
    await enqueueRepositories(stub, { delivery: "d-12", installationId: 1, repositories: repos(700, 3), now });
    await enqueueRepositories(stub, { delivery: "d-13", installationId: 2, repositories: repos(800, 1), now });
    const served: number[] = [];
    for (let i = 0; i < 3; i++) {
      const before = (await rows(stub, "SELECT repository_id FROM setup_jobs")).map((r) => r.repository_id as number);
      await nextQueueRun(stub);
      await runInDurableObject<import("../src/setup-queue").SetupQueue, void>(stub, async (instance) => { await instance.alarm(); });
      const after = (await rows(stub, "SELECT repository_id FROM setup_jobs")).map((r) => r.repository_id as number);
      served.push(...before.filter((id) => !after.includes(id)));
    }
    expect(served).toEqual([700, 800, 701]);
  });

  it("a rate-limited run keeps the job, blocks the whole queue until retry-after, and counts the attempt", async () => {
    const stub = queue("alarm-ratelimit");
    await clear(stub);
    fakeSetupGithub({ id: 900, name: "repo-900", respond: (method, path) => method === "POST" && path.endsWith("/git/trees")
      ? json(429, { message: "secondary" }, { "retry-after": "120" }) : undefined });
    await enqueueRepositories(stub, { delivery: "d-14", installationId: 1, repositories: repos(900, 1), now: nowSeconds() });
    await runDurableObjectAlarm(stub);
    const [jobRow] = await rows(stub, "SELECT attempts, next_at FROM setup_jobs");
    expect(jobRow!.attempts).toBe(1);
    expect(jobRow!.next_at as number).toBeGreaterThanOrEqual(nowSeconds() + 119);
    const [blocked] = await rows(stub, "SELECT value FROM setup_state WHERE key = 'blocked_until'");
    expect(blocked!.value as number).toBeGreaterThanOrEqual(nowSeconds() + 119);
    expect((await runInDurableObject(stub, (_i, state) => state.storage.getAlarm()))!).toBeGreaterThanOrEqual((nowSeconds() + 119) * 1000);
  });

  it("a job that keeps failing is dropped as gave_up after five attempts", async () => {
    const stub = queue("alarm-giveup");
    await clear(stub);
    fakeSetupGithub({ id: 950, name: "repo-950", respond: () => json(503, { message: "down" }) });
    const logs = captureLogs();
    await enqueueRepositories(stub, { delivery: "d-15", installationId: 1, repositories: repos(950, 1), now: nowSeconds() });
    await rows(stub, "UPDATE setup_jobs SET attempts = 4");
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT * FROM setup_jobs")).toEqual([]);
    expect(logs.lines.map((l) => l.args[0])).toContainEqual({ msg: "setup", outcome: "gave_up", installation_id: 1, repository_id: 950 });
  });

  it("a retried job waits 60 seconds doubled per attempt", async () => {
    const stub = queue("alarm-retry");
    await clear(stub);
    fakeSetupGithub({ id: 960, name: "repo-960", respond: () => json(503, { message: "down" }) });
    await enqueueRepositories(stub, { delivery: "d-16", installationId: 1, repositories: repos(960, 1), now: nowSeconds() });
    await rows(stub, "UPDATE setup_jobs SET attempts = 2");
    await runDurableObjectAlarm(stub);
    const [jobRow] = await rows(stub, "SELECT attempts, next_at FROM setup_jobs");
    expect(jobRow!.attempts).toBe(3);
    expect(jobRow!.next_at as number).toBeGreaterThanOrEqual(nowSeconds() + 239);
  });

  it("jobs older than seven days expire unprocessed", async () => {
    const stub = queue("alarm-expiry");
    await clear(stub);
    const fetchSpy = vi.mocked(globalThis.fetch);
    await enqueueRepositories(stub, { delivery: "d-17", installationId: 1, repositories: repos(970, 1), now: nowSeconds() });
    fetchSpy.mockClear();
    await rows(stub, "UPDATE setup_jobs SET enqueued_at = ?, next_at = 0", nowSeconds() - 7 * 86_400);
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT * FROM setup_jobs")).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("webhook to queue", () => {
  async function deliver(event: string, payload: unknown, delivery: string | null = crypto.randomUUID()) {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": await sign(SECRET, body) };
    if (delivery !== null) headers["x-github-delivery"] = delivery;
    return call("/v1/webhook", { method: "POST", headers, body });
  }
  const created = (installationId: number, repositories: { id: number; full_name: string }[]) => ({
    action: "created", installation: { id: installationId, account: { login: OWNER } }, repository_selection: "all", repositories, sender: { login: "octocat" },
  });

  it("a 300-repository install answers 202 at once with no GitHub call and queues one list job", async () => {
    const stub = queue();
    await clear(stub);
    const fetchSpy = vi.mocked(globalThis.fetch);
    const logs = captureLogs();
    const list = Array.from({ length: 300 }, (_, i) => ({ id: 30_000 + i, full_name: `${OWNER}/r${i}` }));
    const started = Date.now();
    const res = await deliver("installation", created(7001, list));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, handled: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await rows(stub, "SELECT COUNT(*) AS n FROM setup_lists WHERE installation_id = 7001")).toEqual([{ n: 1 }]);
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]!.args[0]).toMatchObject({ msg: "webhook", outcome: "handled", installation_id: 7001, queued: 1, skipped: 0 });
    expect(logs.text().join("\n")).not.toContain("/r1");
  });

  it("a redelivery with the same delivery id is a duplicate and queues nothing", async () => {
    const stub = queue();
    await clear(stub);
    const delivery = crypto.randomUUID();
    const payload = created(7002, [{ id: 31_000, full_name: `${OWNER}/one` }]);
    expect((await deliver("installation", payload, delivery)).status).toBe(202);
    await rows(stub, "DELETE FROM setup_jobs");
    const logs = captureLogs();
    const res = await deliver("installation", payload, delivery);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, handled: false });
    expect(logs.lines[0]!.args[0]).toMatchObject({ msg: "webhook", outcome: "duplicate" });
    expect(await rows(stub, "SELECT * FROM setup_jobs")).toEqual([]);
  });

  it("a handled event without a usable delivery id is invalid_request", async () => {
    for (const delivery of [null, "", "not a guid!", "x".repeat(65)]) {
      const res = await deliver("installation", created(7003, []), delivery);
      expect(res.status, String(delivery)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
    }
  });

  it("installation_repositories added queues an installation list, ignoring payload repositories", async () => {
    const stub = queue();
    await clear(stub);
    const res = await deliver("installation_repositories", { action: "added", installation: { id: 7004 }, repository_selection: "selected",
      repositories_added: [{ id: 32_000, full_name: `${OWNER}/added` }], repositories_removed: [] });
    expect(res.status).toBe(202);
    expect(await rows(stub, "SELECT installation_id FROM setup_lists")).toEqual([{ installation_id: 7004 }]);
    expect(await rows(stub, "SELECT * FROM setup_jobs")).toEqual([]);
  });

  it("uninstalling or suspending cancels the installation's pending jobs, and removal cancels the removed repositories", async () => {
    const stub = queue();
    await clear(stub);
    await deliver("installation", created(7005, [{ id: 33_000, full_name: `${OWNER}/a` }, { id: 33_001, full_name: `${OWNER}/b` }]));
    await deliver("installation", created(7006, [{ id: 34_000, full_name: `${OWNER}/c` }]));
    await enqueueRepositories(stub, { delivery: "f-a", installationId: 7005, now: nowSeconds(), repositories: [{ id: 33_000, fullName: `${OWNER}/a` }, { id: 33_001, fullName: `${OWNER}/b` }] });
    await enqueueRepositories(stub, { delivery: "f-b", installationId: 7006, now: nowSeconds(), repositories: [{ id: 34_000, fullName: `${OWNER}/c` }] });
    const removal = await deliver("installation_repositories", { action: "removed", installation: { id: 7005 }, repository_selection: "selected",
      repositories_added: [], repositories_removed: [{ id: 33_001, full_name: `${OWNER}/b` }] });
    expect(await removal.json()).toEqual({ ok: true, handled: true });
    expect((await rows(stub, "SELECT repository_id FROM setup_jobs ORDER BY repository_id")).map((r) => r.repository_id)).toEqual([33_000, 34_000]);
    await deliver("installation", { action: "deleted", installation: { id: 7005 } });
    await deliver("installation", { action: "suspend", installation: { id: 7006 } });
    expect(await rows(stub, "SELECT * FROM setup_jobs")).toEqual([]);
  });

  it("repeated install and uninstall of the same repository opens at most one setup attempt a day", async () => {
    const stub = queue();
    await clear(stub);
    await rows(stub, "INSERT INTO setup_done (repository_id, finished_at) VALUES (?, ?)", 35_000, nowSeconds() - 60);
    const logs = captureLogs();
    await deliver("installation", created(7007, [{ id: 35_000, full_name: `${OWNER}/again` }]));
    expect(await rows(stub, "SELECT * FROM setup_jobs")).toEqual([]);
    expect(logs.lines[0]!.args[0]).toMatchObject({ outcome: "handled", queued: 1, skipped: 0 });
    await enqueueRepositories(stub, { delivery: "f-cooldown", installationId: 7007, now: nowSeconds(), repositories: [{ id: 35_000, fullName: `${OWNER}/again` }] });
    expect(await rows(stub, "SELECT * FROM setup_jobs")).toEqual([]);
  });
});

describe("the bound configuration", () => {
  it("binds SETUP_QUEUE to the SetupQueue Durable Object", () => {
    expect((env as unknown as Record<string, unknown>).SETUP_QUEUE).toBeDefined();
  });
});
