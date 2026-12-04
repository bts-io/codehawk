import type { BrowserWorker } from "./browser-types.ts";
import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./flows.ts";
import { diagnoseFlow } from "./flows-diagnosis.ts";
import { COMMENT_MARKER } from "./flows-comment.ts";

const REPO = "acme/shop";
const SHA = "a".repeat(40);
const ORIGIN = "https://shop-git-feature-acme.vercel.app";
const BYPASS = "fixture-bypass-value-7c41e2";
const TOKEN = "fixture-github-token-31b9";

const LIBRARY = {
  about: "Shop fixture",
  sign_in: { path: "/sign-in", email_label: "Email", password_label: "Password", submit: "Sign in", code_label: "Code", signed_in_path: "/app" },
  users: { owner: { email: "owner@example.test", password: "fixture-only-password", totp_secret: "fixture-only-totp-seed" } },
  flows: [{ name: "Open Overview", user: "owner", start: "/app", steps: ["Check that the page shows the Overview heading."] }],
};

const PATCH = "@@ -1,2 +1,3 @@\n export function total(a, b) {\n+  return a + b + 1;\n }";

interface Scenario {
  split?: boolean;
  pulls?: Record<string, unknown>[];
  deployments?: Record<string, unknown>[];
  statuses?: Record<number, Record<string, unknown>[]>;
  env?: Record<string, string>;
  readinessStatus?: number;
  driver?: Record<string, unknown>;
  argv?: string[];
  pollStates?: string[];
  failStep?: "pull" | "deployment" | "statuses";
}

const pull = (overrides: Record<string, unknown> = {}) => ({
  number: 7, state: "open", draft: false, labels: [{ name: "hawk-browser-flows" }],
  head: { sha: SHA, repo: { full_name: REPO } }, base: { repo: { full_name: REPO } }, ...overrides,
});
const deployment = (id: number, environment = "Preview") => ({ id, sha: SHA, environment, production_environment: false, transient_environment: true, creator: { login: "vercel[bot]" } });
const status = (id: number, state: string, url = ORIGIN) => ({ id, state, environment_url: url, log_url: "https://vercel.com/acme/shop/logs", target_url: "https://vercel.com/acme/shop/logs", creator: { login: "vercel[bot]" } });

async function run({ split = false, pulls = [pull()], deployments = [deployment(3)], statuses = { 3: [status(9, "success")] }, env = {}, readinessStatus = 200, driver = { step: 1, action: "done" }, argv = [], pollStates, failStep }: Scenario = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "hawk-preview-main-")));
  const previous = process.cwd();
  process.chdir(cwd);
  onTestFinished(async () => { process.chdir(previous); await rm(cwd, { recursive: true, force: true }); });
  await writeFile(join(cwd, "flows.json"), JSON.stringify(LIBRARY));

  const requests: string[] = [];
  const comments: string[] = [];
  const github = {
    async request(method: string, path: string, body?: { body: string }) {
      requests.push(`${method} ${path}`);
      const failurePath = failStep === "pull" ? `/repos/${REPO}/pulls/7` : failStep === "deployment" ? `/repos/${REPO}/deployments/3` : failStep === "statuses" ? `/repos/${REPO}/deployments/3/statuses` : "";
      if (failurePath && path.split("?")[0] === failurePath) throw Object.assign(new Error("fixture failure"), { status: failStep === "statuses" ? 503 : 404 });
      const [route, query = ""] = path.split("?");
      const params = new URLSearchParams(query);
      let match;
      if (route === `/repos/${REPO}`) return { status: 200, data: { default_branch: "main" } };
      if (route === `/repos/${REPO}/contents/.github/codehawk.json`) {
        assert.equal(params.get("ref"), "main", "preview settings come from the default branch");
        return { status: 200, data: { content: Buffer.from(JSON.stringify({ provider: "openai", model: "fixture-model" })).toString("base64") } };
      }
      if (method === "PATCH") { comments.push(body!.body); return { status: 200, data: {} }; }
      if (route === `/repos/${REPO}/commits/${SHA}/pulls`) return { status: 200, data: pulls };
      if ((match = route!.match(/^\/repos\/acme\/shop\/pulls\/(\d+)$/))) return { status: 200, data: pulls.find((p) => String(p.number) === match![1]) };
      if (route === `/repos/${REPO}/pulls/7/files`) return { status: 200, data: [{ filename: "src/total.ts", status: "modified", patch: PATCH }] };
      if (route === `/repos/${REPO}/issues/7/comments` || route === `/repos/${REPO}/issues/11/comments`) return { status: 200, data: [] };
      if (route === `/repos/${REPO}/deployments`) return { status: 200, data: Number(params.get("page") ?? 1) === 1 ? deployments.filter((d) => d.sha === params.get("sha")) : [] };
      if ((match = route!.match(/^\/repos\/acme\/shop\/deployments\/(\d+)\/statuses$/))) return { status: 200, data: pollStates ? [status(9, pollStates.shift() ?? "pending")] : statuses[Number(match[1])] ?? [] };
      if ((match = route!.match(/^\/repos\/acme\/shop\/deployments\/(\d+)$/))) return { status: 200, data: deployments.find((d) => String(d.id) === match![1]) };
      throw new Error(`unexpected ${method} ${path}`);
    },
    async comment(_number: number, text: string) { comments.push(text); return { id: 1 }; },
  };

  const modelCalls: { role: string; prompt: string }[] = [];
  const gateway = {
    completeJson: async () => { throw new Error("roles must be used"); },
    forRole: (role: string) => ({
      completeJson: async ({ prompt }: { prompt: string }) => {
        modelCalls.push({ role, prompt });
        if (role === "flows_driver") return { value: driver };
        if (role === "flows_diagnosis") return { value: { status: "inconclusive", summary: "Not enough evidence.", citations: [] } };
        throw new Error(`unexpected role ${role}`);
      },
    }),
  };

  const startFlows: Record<string, unknown>[] = [];
  let browserStarts = 0;
  const startBrowser = async () => {
    browserStarts++;
    const worker: BrowserWorker = {
      launch: async () => ({}),
      startFlow: async (params) => { startFlows.push(params as Record<string, unknown>); return {}; },
      signIn: async () => ({}),
      readPage: async () => ({ url: `${ORIGIN}/app`, title: "Overview", snapshot: "- heading \"Overview\"" }),
      perform: async () => "ok",
      finishFlow: async () => ({ videoPath: null, screenshotPath: null, consoleErrors: [], networkFailures: [] }),
      close: async () => {},
    };
    return worker;
  };

  const spawned: string[][] = [];
  const spawn = ((file: string, args: string[]) => { spawned.push([file, ...args]); throw new Error("no process may start in these tests"); }) as never;
  const probes: { url: string; headers: unknown }[] = [];
  const readiness = {
    fetch: async (url: string | URL | Request, init: RequestInit) => { probes.push({ url: String(url), headers: init.headers }); return { status: readinessStatus, body: null }; },
    sleep: async () => {},
    attempts: 2,
  };
  const store = { put: async () => "" };
  const logs: string[] = [];

  const runtimeEnv = {
    PATH: "/usr/bin",
    GITHUB_REPOSITORY: REPO,
    GITHUB_TOKEN: TOKEN,
    CODEHAWK_OPENAI_API_KEY: "fixture-provider-key",
    GITHUB_RUN_ID: "1",
    CODEHAWK_BOT_LOGIN: "codehawk-app[bot]",
    PR_HEAD_SHA: SHA,
    FLOWS_BASE_URL: "http://localhost:3000",
    FLOWS_TARGET: "preview",
    FLOWS_PREVIEW_ENVIRONMENTS: "Preview",
    FLOWS_PREVIEW_HOSTS: "*.vercel.app",
    FLOWS_PREVIEW_CREATORS: "vercel[bot]",
    PR_NUMBER: "7",
    FLOWS_PREVIEW_WAIT_SECONDS: "30",
    ...env,
  };
  const deps = { spawn, readiness, github, gateway, startBrowser, store } as never;
  let prepared = "", browserRequests: string[] = [];
  if (split) {
    assert.equal(await main([], { ...runtimeEnv, CODEHAWK_FLOWS_STAGE: "prepare" }, () => {}, deps), 0);
    prepared = await readFile(join(cwd, ".codehawk-preview/context.json"), "utf8");
  }
  const start = requests.length;
  const code = await main(["--library", "--flows", "flows.json", ...argv], split
    ? { ...runtimeEnv, GITHUB_TOKEN: "", CODEHAWK_FLOWS_STAGE: "browser" }
    : runtimeEnv, (line: string) => logs.push(line), deps);
  if (split) {
    browserRequests = requests.slice(start);
    // The report job has no checkout. Posting must not read caller files or run processes.
    await rm(join(cwd, "flows.json"));
    assert.equal(await main([], { ...runtimeEnv, CODEHAWK_FLOWS_STAGE: "report" }, () => {}, deps), 0);
  }

  const results = await readFile(join(cwd, ".codehawk-flows", "results.json"), "utf8").catch(() => "");
  return { code, requests, comments, modelCalls, startFlows, browserStarts, spawned, probes, logs, results, prepared, browserRequests };
}

test("split preview jobs resolve file settings before the token-free browser and post only in the trusted report job", async () => {
  const outcome = await run({ split: true });
  assert.equal(outcome.code, 0, outcome.logs.join("\n"));
  assert.deepEqual(outcome.browserRequests, [], "the browser job makes no GitHub API requests");
  assert.deepEqual(outcome.spawned, [], "neither trusted job runs caller code");
  const context = JSON.parse(outcome.prepared);
  assert.equal(context.settings.provider, "openai");
  assert.equal(context.settings.model, "fixture-model");
  assert.equal(context.branch, "main");
  assert.ok(!outcome.prepared.includes(TOKEN));
  assert.ok(!outcome.prepared.includes("fixture-provider-key"));
  assert.equal(outcome.comments.length, 1);
  assert.ok(outcome.comments[0]!.includes(`Target: preview ${ORIGIN}`));
  assert.equal(outcome.browserStarts, 1);
});

test("the preview browser stage refuses GitHub tokens and OIDC request credentials before reading caller files", async () => {
  for (const credentials of [{ GITHUB_TOKEN: TOKEN }, { ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test" }, { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-token" }]) {
    await assert.rejects(main([], { CODEHAWK_FLOWS_STAGE: "browser", FLOWS_TARGET: "preview", ...credentials }), /must have no GitHub token or OIDC access/);
  }
});

test("a passing run tests the preview with no image or start command and says application logs were not provided", async () => {
  const outcome = await run();
  assert.equal(outcome.code, 0, outcome.logs.join("\n"));
  assert.deepEqual(outcome.spawned, [], "no application container starts");
  assert.equal(outcome.browserStarts, 1);
  assert.deepEqual(outcome.startFlows.map(({ baseUrl, bypass }) => ({ baseUrl, bypass })), [{ baseUrl: ORIGIN, bypass: null }]);
  assert.equal(outcome.probes[0]!.url, `${ORIGIN}/`);
  assert.equal(outcome.comments.length, 1);
  const body = outcome.comments[0]!;
  assert.ok(body.startsWith(`${COMMENT_MARKER}\n### Code Hawk test run\nTarget: preview ${ORIGIN}\n`));
  assert.ok(body.includes(`1 flow on \`${SHA.slice(0, 12)}\`: 1 passed, 0 application failures, 0 environment blockers.`), body);
  assert.ok(body.includes(`Tested the preview deployment \`${ORIGIN}\` in \`Preview\`. Application logs were not provided, so diagnosis used browser evidence only.`), body);
  assert.ok(outcome.requests.includes(`GET /repos/${REPO}/deployments?sha=${SHA}&per_page=100&page=1`));
  const record = JSON.parse(outcome.results);
  assert.deepEqual(record.target, { kind: "preview", origin: ORIGIN, environment: "Preview", deploymentId: 3 });
  assert.ok(!outcome.modelCalls.some((call) => call.role === "flows_diagnosis"));
});

test("a protected preview gets its bypass header in the readiness probe and the browser, and the secret is never reported", async () => {
  const outcome = await run({ env: { FLOWS_PREVIEW_BYPASS: "vercel", CODEHAWK_PREVIEW_BYPASS_SECRET: BYPASS } });
  assert.equal(outcome.code, 0, outcome.logs.join("\n"));
  assert.deepEqual(outcome.probes[0]!.headers, { "x-vercel-protection-bypass": BYPASS });
  assert.deepEqual(outcome.startFlows[0]!.bypass, { origin: ORIGIN, headers: { "x-vercel-protection-bypass": BYPASS } });
  for (const text of [...outcome.comments, outcome.results, outcome.logs.join("\n"), ...outcome.modelCalls.map((call) => call.prompt)]) {
    assert.ok(!text.includes(BYPASS), "the bypass secret leaked");
    assert.ok(!text.includes(TOKEN), "the GitHub token leaked");
  }
});

test("a protected preview without a bypass is an environment blocker that names the refusal", async () => {
  const outcome = await run({ readinessStatus: 401 });
  assert.equal(outcome.code, 1);
  assert.equal(outcome.startFlows.length, 0);
  assert.ok(!outcome.modelCalls.length);
  const body = outcome.comments[0]!;
  assert.ok(body.includes("0 passed, 0 application failures, 1 environment blocker."), body);
  assert.ok(body.includes("the preview deployment refused access (HTTP 401). A protected preview needs preview-bypass and its secret"), body);
});

test("a missing preview posts what was looked for and never starts a browser or asks a model", async () => {
  const outcome = await timedRun({ deployments: [], statuses: {}, env: { FLOWS_DEPLOYMENT_ID: "" }, pulls: [pull()] });
  assert.equal(outcome.code, 1);
  assert.equal(outcome.browserStarts, 0);
  assert.equal(outcome.modelCalls.length, 0);
  assert.deepEqual(outcome.spawned, []);
  assert.equal(outcome.comments.length, 1);
  assert.ok(outcome.comments[0]!.includes(`No successful preview deployment was found for \`${SHA.slice(0, 12)}\`. The flows did not run.`), outcome.comments[0]);
});

test("a pull_request run with PR_NUMBER looks up the preview for its head SHA", async () => {
  const outcome = await run({ env: { PR_NUMBER: "7", FLOWS_DEPLOYMENT_ID: "" } });
  assert.equal(outcome.code, 0, outcome.logs.join("\n"));
  assert.ok(outcome.requests.includes(`GET /repos/${REPO}/pulls/7`));
  assert.ok(outcome.requests.includes(`GET /repos/${REPO}/deployments?sha=${SHA}&per_page=100&page=1`));
});

test("a failed deployment posts its state and never starts a browser", async () => {
  const outcome = await run({ statuses: { 3: [status(9, "failure")] } });
  assert.equal(outcome.code, 1);
  assert.equal(outcome.browserStarts, 0);
  assert.equal(outcome.modelCalls.length, 0);
  assert.ok(outcome.comments[0]!.includes(`The preview deployment for \`${SHA.slice(0, 12)}\` in \`Preview\` reported failure. The flows did not run.`), outcome.comments[0]);
});

test("an unlabelled pull request and a draft end quietly", async () => {
  for (const scenario of [
    { pulls: [pull({ labels: [] })] },
    { pulls: [pull({ draft: true })] },
  ]) {
    const outcome = await run(scenario);
    assert.equal(outcome.code, 0, outcome.logs.join("\n"));
    assert.equal(outcome.comments.length, 0);
    assert.equal(outcome.browserStarts, 0);
  }
});

test("a fork pull request is refused with a comment before any deployment or browser", async () => {
  const outcome = await run({ env: { PR_NUMBER: "11" }, pulls: [pull({ number: 11, head: { sha: SHA, repo: { full_name: "mallory/shop" } } })] });
  assert.equal(outcome.code, 1);
  assert.equal(outcome.browserStarts, 0);
  assert.ok(outcome.requests.every((request) => !request.includes("/deployments")));
  assert.ok(outcome.comments[0]!.includes("Code Hawk does not run browser flows for pull requests from forks. The flows did not run."));
});

test("an address outside preview-hosts is refused and never probed", async () => {
  const outcome = await run({ statuses: { 3: [status(9, "success", "https://attacker.example.test")] } });
  assert.equal(outcome.code, 1);
  assert.equal(outcome.probes.length, 0);
  assert.equal(outcome.browserStarts, 0);
  assert.ok(outcome.comments[0]!.includes("gave an address Code Hawk does not test: the host attacker.example.test is not in preview-hosts. The flows did not run."));
});

test("an application failure on a preview is diagnosed from browser evidence only", async () => {
  const outcome = await run({ driver: { step: 1, action: "fail", reason: "The Overview heading is missing." } });
  assert.equal(outcome.code, 1);
  const diagnosis = outcome.modelCalls.find((call) => call.role === "flows_diagnosis");
  assert.ok(diagnosis, "diagnosis was asked");
  assert.ok(diagnosis.prompt.includes("Application log evidence:\nNot provided. The flows tested a preview deployment, so only browser evidence is available."), diagnosis.prompt);
  assert.ok(!diagnosis.prompt.includes('"applicationLogs"'));
  const body = outcome.comments[0]!;
  assert.ok(body.includes("Application logs were not provided, so diagnosis used browser evidence only."), body);
});

test("diagnosis keeps its captured application log section by default", async () => {
  const prompts: string[] = [];
  const gateway = { forRole: () => ({ completeJson: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return { value: { status: "inconclusive", summary: "x", citations: [] } }; } }) };
  const result = { name: "Flow", user: "owner", status: "failed", outcome: "application_failure", step: 1, stepText: "", url: "", reason: "", history: [],
    evidence: { consoleErrors: [], networkFailures: [], applicationLogs: [{ stream: "stderr", text: "boom" }] } };
  await diagnoseFlow({ gateway: gateway as never, result, files: [{ filename: "src/total.ts", patch: PATCH }] });
  await diagnoseFlow({ gateway: gateway as never, result, files: [{ filename: "src/total.ts", patch: PATCH }], applicationLogs: "not_provided" } as never);
  assert.ok(prompts[0]!.includes('"applicationLogs"'));
  assert.ok(prompts[1]!.includes("Application log evidence:\nNot provided. The flows tested a preview deployment, so only browser evidence is available."));
  assert.ok(!prompts[1]!.includes("boom"));
});


async function timedRun(scenario: Scenario) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let finished = false;
    const pending = run(scenario).finally(() => { finished = true; });
    while (!finished) {
      await new Promise<void>((done) => setImmediate(done));
      if (vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
    }
    return await pending;
  } finally { vi.useRealTimers(); }
}

test("a preview succeeds after two deployment polls fifteen seconds apart", async () => {
  const outcome = await timedRun({ pollStates: ["pending", "success"] });
  assert.equal(outcome.code, 0, outcome.logs.join("\n"));
  assert.equal(outcome.requests.filter((request) => request.includes("/statuses?")).length, 2);
  assert.equal(outcome.browserStarts, 1);
});

test("a missing or still pending preview times out with a missing-preview comment naming the wait", async () => {
  for (const scenario of [{ deployments: [], statuses: {} }, { statuses: { 3: [status(9, "pending")] } }]) {
    const outcome = await timedRun(scenario);
    assert.equal(outcome.code, 1);
    assert.equal(outcome.browserStarts, 0);
    assert.equal(outcome.modelCalls.length, 0);
    assert.match(outcome.comments[0]!, /No successful preview deployment was found/);
    assert.match(outcome.comments[0]!, /30 seconds/);
  }
});

test("preview mode refuses local-out before starting any processes", async () => {
  await assert.rejects(run({ argv: ["--local-out", "results"] }), { message: "FLOWS_TARGET preview does not support --local-out" });
});

test("preview lookup failures retry once and name the failed step in a missing-preview comment", async () => {
  for (const failStep of ["pull", "deployment", "statuses"] as const) {
    const outcome = await timedRun({ failStep, env: failStep === "deployment" ? { FLOWS_DEPLOYMENT_ID: "3" } : {} });
    assert.equal(outcome.code, 1);
    assert.equal(outcome.browserStarts, 0);
    assert.match(outcome.comments[0]!, /No successful preview deployment was found/);
    assert.ok(outcome.comments[0]!.includes(failStep), outcome.comments[0]);
    const path = failStep === "pull" ? "/pulls/7" : failStep === "deployment" ? "/deployments/3" : "/deployments/3/statuses?per_page=100";
    assert.equal(outcome.requests.filter((request) => request.endsWith(path)).length, 2);
  }
});
