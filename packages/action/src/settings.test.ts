// Contract tests for issue #15: one settings file for provider, models and spend caps.
import { test } from "vitest";
import assert from "node:assert/strict";
import { ROLES } from "./inference-config.ts";
import {
  CAP_JOBS,
  SETTINGS_SECRETS,
  SETUP_MARKER,
  SettingsError,
  SetupError,
  capFor,
  checkSetup,
  parseSettings,
  reportSetup,
  resolveSetup,
  settingsEditNote,
  settingsToInference,
  setupErrorFrom,
  setupMessage,
  setupSummary,
  spendLine,
} from "./settings.ts";

const KEY = "sk-test-0123456789abcdef";
const repo = "example/example-repo";
const PATH = ".github/codehawk.json";

/** A fake GitHub `request` that serves one default branch and one settings file, and records every call. */
function fakeGitHub(files: Record<string, unknown>, { branch = "main", comments = [] as { id: number; body: string; user: { type: string; login: string } }[] } = {}) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const github = {
    calls,
    comments,
    async request(method: string, path: string, body?: unknown) {
      calls.push({ method, path, body });
      if (method === "GET" && path === `/repos/${repo}`) return { status: 200, data: { default_branch: branch } };
      if (method === "GET" && path === `/repos/${repo}/contents/?ref=${branch}`) return { status: 200, data: [] };
      const match = /^\/repos\/example\/example-repo\/contents\/(.+)\?ref=(.+)$/.exec(path);
      if (method === "GET" && match) {
        const key = `${decodeURIComponent(match[1]!)}@${decodeURIComponent(match[2]!)}`;
        if (!(key in files)) throw Object.assign(new Error("Not Found"), { status: 404 });
        const text = typeof files[key] === "string" ? files[key] as string : JSON.stringify(files[key]);
        return { status: 200, data: { encoding: "base64", content: Buffer.from(text).toString("base64") } };
      }
      if (method === "DELETE") return { status: 204, data: null };
      throw new Error(`unexpected request ${method} ${path}`);
    },
    async listIssueComments() { return comments; },
    async comment(number: number, body: string) { calls.push({ method: "COMMENT", path: String(number), body }); return { id: 77, url: "" }; },
    async updateComment(id: number, body: string) { calls.push({ method: "UPDATE", path: String(id), body }); return { id, url: "" }; },
  };
  return github;
}

/** A fake fetch for key and model probes. `routes` maps a URL to a status and optional JSON body. */
function fakeFetch(routes: Record<string, { status: number; body?: unknown } | Error>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new Error(`unexpected probe ${url}`);
    if (route instanceof Error) throw route;
    return new Response(route.body === undefined ? null : JSON.stringify(route.body), { status: route.status });
  };
  return { fetch, calls };
}

// ---------- schema and mapping ----------

test("a two-line settings file maps to one direct OpenAI connection used by every role", () => {
  const { config, fields } = settingsToInference(parseSettings({ provider: "openai", model: "gpt-5.6-sol" }));
  assert.deepEqual(config.connections, { openai: { type: "openai", secret: "CODEHAWK_OPENAI_API_KEY" } });
  assert.deepEqual(config.profiles, { default: { connection: "openai", model: "gpt-5.6-sol" } });
  assert.equal(config.default_profile, "default");
  for (const role of ROLES) assert.deepEqual(config.roles[role], { profile: "default", fallbacks: [] });
  assert.deepEqual(fields, { default: "model" });
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.connections.openai));
});

test("settings keys sit beside the existing repository sections without disturbing them", () => {
  const settings = parseSettings({ $schema: "x", project: "Shop", pr_review: { rules: ["a"], rule_chars: 0 }, provider: "anthropic", model: "claude-opus-5-5" });
  assert.equal(settings.provider, "anthropic");
  assert.equal(settings.model, "claude-opus-5-5");
});

test("each direct provider uses its own standard secret name", () => {
  assert.deepEqual(SETTINGS_SECRETS, {
    openai: "CODEHAWK_OPENAI_API_KEY", anthropic: "CODEHAWK_ANTHROPIC_API_KEY", google: "CODEHAWK_GOOGLE_API_KEY",
    "openai-compatible": "CODEHAWK_GATEWAY_TOKEN", cloudflare: "CODEHAWK_GATEWAY_TOKEN",
  });
  for (const provider of ["anthropic", "google"] as const) {
    const { config } = settingsToInference(parseSettings({ provider, model: "some-model" }));
    assert.deepEqual(config.connections, { [provider]: { type: provider, secret: SETTINGS_SECRETS[provider] } });
  }
});

test("an OpenAI-compatible gateway endpoint maps through the existing endpoint policy", () => {
  const { config } = settingsToInference(parseSettings({ provider: "openai-compatible", base_url: "https://models.example.com/v1/", model: "vendor/model", price: { input: 2, output: 8 } }));
  assert.deepEqual(config.connections, { compatible_1: { type: "openai-compatible", base_url: "https://models.example.com/v1", secret: "CODEHAWK_GATEWAY_TOKEN" } });
  assert.deepEqual(config.profiles.default, { connection: "compatible_1", model: "vendor/model", price: { input: 2, output: 8 } });
});

test("a Cloudflare AI Gateway endpoint is split into account and gateway ids with its upstream provider", () => {
  const { config } = settingsToInference(parseSettings({
    provider: "cloudflare", base_url: "https://gateway.ai.cloudflare.com/v1/acct_1/review", upstream: "anthropic", model: "claude-opus-5-5",
  }));
  assert.deepEqual(config.connections, { cloudflare_1: { type: "cloudflare", account_id: "acct_1", gateway_id: "review", secret: "CODEHAWK_GATEWAY_TOKEN" } });
  assert.deepEqual(config.profiles.default, { connection: "cloudflare_1", model: "claude-opus-5-5", provider: "anthropic" });
});

test("invalid settings name the field that is wrong", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ provider: "openai" }, "model"],
    [{ model: "gpt-5.6-sol" }, "provider"],
    [{ provider: "azure", model: "m" }, "provider"],
    [{ provider: "openai", model: "bad model id" }, "model"],
    [{ provider: "openai", model: "m", base_url: "https://models.example.com/v1" }, "base_url"],
    [{ provider: "openai-compatible", model: "m" }, "base_url"],
    [{ provider: "openai-compatible", model: "m", base_url: "http://models.example.com/v1" }, "base_url"],
    [{ provider: "openai-compatible", model: "m", base_url: "https://localhost/v1" }, "base_url"],
    [{ provider: "cloudflare", model: "m", base_url: "https://gateway.ai.cloudflare.com/v1/a/b" }, "upstream"],
    [{ provider: "cloudflare", model: "m", upstream: "openai", base_url: "https://evil.example.com/v1/a/b" }, "base_url"],
    [{ provider: "openai", model: "m", upstream: "openai" }, "upstream"],
    [{ provider: "openai", model: "m", api_key: KEY }, "api_key"],
    [{ provider: "openai", model: "m", credential: 9 }, "credential"],
    [{ provider: "openai", model: "m", jobs: { review: { model: "x" } } }, "jobs.review"],
    [{ provider: "openai", model: "m", jobs: { pr_review: { fallbacks: [{ provider: "google" }] } } }, "jobs.pr_review.fallbacks.0.model"],
    [{ provider: "openai", model: "m", caps: { pr_review: 0 } }, "caps.pr_review"],
    [{ provider: "openai", model: "m", caps: { everything: 1 } }, "caps.everything"],
  ];
  for (const [raw, path] of cases) {
    assert.throws(() => parseSettings(raw), (error: unknown) => {
      assert.ok(error instanceof SettingsError, `${JSON.stringify(raw)} should throw SettingsError`);
      assert.equal(error.path, path, JSON.stringify(raw));
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  }
});

test("a file with neither provider nor model parses, and mapping it reports no settings", () => {
  const settings = parseSettings({ project: "Shop" });
  assert.throws(() => settingsToInference(settings), (error: unknown) => error instanceof SetupError && error.kind === "no_settings");
});

test("mixed per-job models get their own connections, profiles, fallbacks and field paths", () => {
  const { config, fields } = settingsToInference(parseSettings({
    provider: "openai", model: "gpt-5.6-sol", reasoning_effort: "low",
    jobs: {
      pr_review: { model: "gpt-5.6-luna", fallbacks: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] },
      weekly_confirm: { provider: "google", model: "gemini-3.7-pro" },
      flows_driver: { provider: "openai-compatible", base_url: "https://models.example.com/v1", model: "vendor/driver", credential: 3 },
    },
  }));
  assert.deepEqual(Object.keys(config.connections), ["openai", "anthropic", "google", "compatible_1"]);
  assert.deepEqual(config.connections.anthropic, { type: "anthropic", secret: "CODEHAWK_ANTHROPIC_API_KEY" });
  assert.deepEqual(config.connections.compatible_1, { type: "openai-compatible", base_url: "https://models.example.com/v1", secret: "CODEHAWK_CREDENTIAL_3" });
  assert.deepEqual(config.profiles.pr_review, { connection: "openai", model: "gpt-5.6-luna", reasoning_effort: "low" });
  assert.deepEqual(config.profiles.pr_review_fallback_1, { connection: "anthropic", model: "claude-sonnet-5-5" });
  assert.deepEqual(config.profiles.weekly_confirm, { connection: "google", model: "gemini-3.7-pro" });
  assert.deepEqual(config.roles.pr_review, { profile: "pr_review", fallbacks: ["pr_review_fallback_1"] });
  assert.deepEqual(config.roles.weekly_confirm, { profile: "weekly_confirm", fallbacks: [] });
  assert.deepEqual(config.roles.pr_summary, { profile: "default", fallbacks: [] });
  assert.equal(fields.pr_review_fallback_1, "jobs.pr_review.fallbacks.0.model");
  assert.equal(fields.weekly_confirm, "jobs.weekly_confirm.model");
});

test("the mapped document runs through createInference and reads only the named secret", async () => {
  const { createInference } = await import("./inference.ts");
  const { createSpend } = await import("./gateway.ts");
  const { config } = settingsToInference(parseSettings({ provider: "openai", model: "gpt-5.6-sol" }));
  const seen: { url: string; auth: string }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    seen.push({ url, auth: (init.headers as Record<string, string>).authorization! });
    return Response.json({ choices: [{ message: { content: "{\"ok\":true}" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  };
  const client = createInference({ config, env: { CODEHAWK_OPENAI_API_KEY: KEY, CODEHAWK_CREDENTIAL_1: "other" }, spend: createSpend(null, { allowUncapped: true }), fetch, metadata: { source: "test", job: "settings" } });
  await client.completeJson({ role: "pr_review", prompt: "hi" });
  assert.deepEqual(seen, [{ url: "https://api.openai.com/v1/chat/completions", auth: `Bearer ${KEY}` }]);
});

// ---------- caps ----------

test("no spend cap unless one is set", () => {
  assert.deepEqual(CAP_JOBS, ["pr_review", "pr_reply", "weekly", "fix_issues", "fix_issues_per_issue", "flows"]);
  const settings = parseSettings({ provider: "openai", model: "m" });
  for (const job of CAP_JOBS) assert.equal(capFor(settings, job), null, job);
});

test("caps on: the caps block sets each job's limit", () => {
  const settings = parseSettings({ provider: "openai", model: "m", caps: { pr_review: 1.5, pr_reply: 0.1, weekly: 3, fix_issues: 4, fix_issues_per_issue: 1, flows: 2 } });
  assert.deepEqual(["pr_review", "pr_reply", "weekly", "fix_issues", "fix_issues_per_issue", "flows"].map((job) => capFor(settings, job as never)), [1.5, 0.1, 3, 4, 1, 2]);
  assert.equal(capFor(parseSettings({ provider: "openai", model: "m", caps: { pr_review: null } }), "pr_review"), null);
});

test("the spend line reports spend with and without a cap", async () => {
  const { createSpend } = await import("./gateway.ts");
  const capped = createSpend(2);
  capped.settle(capped.reserve("m", 0.5), { model: "m", usd: 0.125 });
  assert.equal(spendLine(capped), "Model spend $0.1250 of the $2 cap");
  assert.equal(spendLine(createSpend(null, { allowUncapped: true })), "Model spend $0.0000 (uncapped)");
});

test("an uncapped per-issue fix spend shares the run ledger without throwing", async () => {
  const { issueSpend } = await import("./fix-issues.ts");
  const { createSpend } = await import("./gateway.ts");
  const run = createSpend(null, { allowUncapped: true });
  const issue = issueSpend(run, null);
  issue.settle(issue.reserve("m", 100), { model: "m", usd: 50 });
  assert.equal(issue.cap, null);
  assert.equal(run.spent(), 50);
});

// ---------- default-branch read ----------

test("settings are read from the default branch only, never from the pull request head or base checkout", async () => {
  const github = fakeGitHub({ [`${PATH}@trunk`]: { provider: "openai", model: "gpt-5.6-sol" }, [`${PATH}@feature`]: { provider: "google", model: "evil" } }, { branch: "trunk" });
  const setup = await resolveSetup({ github, repo, path: PATH, env: { CODEHAWK_OPENAI_API_KEY: KEY } });
  assert.equal(setup.branch, "trunk");
  assert.equal(setup.inference.profiles.default!.model, "gpt-5.6-sol");
  assert.deepEqual(github.calls.map((c) => c.path), [`/repos/${repo}`, `/repos/${repo}/contents/.github/codehawk.json?ref=trunk`]);
});

test("invalid JSON and invalid fields on the default branch become setup errors", async () => {
  const broken = fakeGitHub({ [`${PATH}@main`]: "{ provider: openai" });
  await assert.rejects(resolveSetup({ github: broken, repo, path: PATH, env: {} }),
    (error: unknown) => error instanceof SetupError && error.kind === "invalid_settings" && error.field === "");
  const wrong = fakeGitHub({ [`${PATH}@main`]: { provider: "openai", model: "m", caps: { weekly: -1 } } });
  await assert.rejects(resolveSetup({ github: wrong, repo, path: PATH, env: {} }),
    (error: unknown) => error instanceof SetupError && error.kind === "invalid_settings" && error.field === "caps.weekly");
});

test("no settings file is a no_settings setup error", async () => {
  await assert.rejects(resolveSetup({ github: fakeGitHub({}), repo, path: PATH, env: {} }),
    (error: unknown) => error instanceof SetupError && error.kind === "no_settings");
});

// ---------- key and model checks ----------

const settingsSetup = async (raw: Record<string, unknown>, env: NodeJS.ProcessEnv) => {
  return resolveSetup({ github: fakeGitHub({ [`${PATH}@main`]: raw }), repo, path: PATH, env });
};

test("a missing key is found before any network request and names the secret", async () => {
  const setup = await settingsSetup({ provider: "openai", model: "gpt-5.6-sol" }, {});
  const probe = fakeFetch({});
  await assert.rejects(checkSetup({ setup, roles: ["pr_review", "pr_summary"], fetch: probe.fetch, warn: () => {} }),
    (error: unknown) => error instanceof SetupError && error.kind === "missing_key" && error.secret === "CODEHAWK_OPENAI_API_KEY" && error.provider === "openai");
  assert.equal(probe.calls.length, 0);
});

test("a missing key for a job's fallback is found too, but other jobs' keys are not required", async () => {
  const raw = { provider: "openai", model: "m", jobs: { pr_review: { fallbacks: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] }, weekly_confirm: { provider: "google", model: "g" } } };
  const setup = await settingsSetup(raw, { CODEHAWK_OPENAI_API_KEY: KEY });
  const ok = { status: 200, body: { id: "m" } };
  await assert.rejects(checkSetup({ setup, roles: ["pr_review"], fetch: fakeFetch({ "https://api.openai.com/v1/models/m": ok }).fetch, warn: () => {} }),
    (error: unknown) => error instanceof SetupError && error.secret === "CODEHAWK_ANTHROPIC_API_KEY");
  await checkSetup({ setup, roles: ["pr_summary"], fetch: fakeFetch({ "https://api.openai.com/v1/models/m": ok }).fetch, warn: () => {} });
});

test("key probes use each provider's free model lookup with a timeout and no redirects", async () => {
  const raw = { provider: "openai", model: "gpt-5.6-sol", jobs: { pr_summary: { provider: "anthropic", model: "claude-opus-5-5" }, pr_reply: { provider: "google", model: "gemini-3.7-pro" } } };
  const setup = await settingsSetup(raw, { CODEHAWK_OPENAI_API_KEY: "o-key", CODEHAWK_ANTHROPIC_API_KEY: "a-key", CODEHAWK_GOOGLE_API_KEY: "g-key" });
  const probe = fakeFetch({
    "https://api.openai.com/v1/models/gpt-5.6-sol": { status: 200, body: { id: "gpt-5.6-sol" } },
    "https://api.anthropic.com/v1/models/claude-opus-5-5": { status: 200, body: { id: "claude-opus-5-5" } },
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.7-pro": { status: 200, body: { name: "models/gemini-3.7-pro" } },
  });
  await checkSetup({ setup, roles: ["pr_review", "pr_summary", "pr_reply"], fetch: probe.fetch, warn: () => {} });
  assert.deepEqual(probe.calls.map((c) => c.url), [
    "https://api.openai.com/v1/models/gpt-5.6-sol", "https://api.anthropic.com/v1/models/claude-opus-5-5",
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.7-pro"]);
  const headers = probe.calls.map((c) => c.init.headers as Record<string, string>);
  assert.equal(headers[0]!.authorization, "Bearer o-key");
  assert.equal(headers[1]!["x-api-key"], "a-key");
  assert.equal(headers[1]!["anthropic-version"], "2023-06-01");
  assert.equal(headers[2]!["x-goog-api-key"], "g-key");
  for (const call of probe.calls) {
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.redirect, "error");
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.equal(call.init.body, undefined);
  }
});

test("a bad model name is an unknown_model setup error with its field", async () => {
  const setup = await settingsSetup({ provider: "openai", model: "gpt-5.6-sool" }, { CODEHAWK_OPENAI_API_KEY: KEY });
  const probe = fakeFetch({ "https://api.openai.com/v1/models/gpt-5.6-sool": { status: 404, body: { error: { message: "The model does not exist" } } } });
  await assert.rejects(checkSetup({ setup, roles: ["pr_review"], fetch: probe.fetch, warn: () => {} }),
    (error: unknown) => error instanceof SetupError && error.kind === "unknown_model" && error.model === "gpt-5.6-sool" && error.field === "model");
});

test("a rejected key is a key_rejected setup error and the key never appears in it", async () => {
  for (const [raw, url, status] of [
    [{ provider: "openai", model: "m" }, "https://api.openai.com/v1/models/m", 401],
    [{ provider: "anthropic", model: "m" }, "https://api.anthropic.com/v1/models/m", 403],
    [{ provider: "google", model: "m" }, "https://generativelanguage.googleapis.com/v1beta/models/m", 400],
  ] as const) {
    const env = { CODEHAWK_OPENAI_API_KEY: KEY, CODEHAWK_ANTHROPIC_API_KEY: KEY, CODEHAWK_GOOGLE_API_KEY: KEY };
    const setup = await settingsSetup(raw, env);
    await assert.rejects(checkSetup({ setup, roles: ["pr_review"], fetch: fakeFetch({ [url]: { status, body: { error: { message: KEY, details: [{ reason: "API_KEY_INVALID" }] } } } }).fetch, warn: () => {} }),
      (error: unknown) => {
        assert.ok(error instanceof SetupError && error.kind === "key_rejected" && error.status === status);
        assert.ok(!JSON.stringify({ ...error, message: error.message }).includes(KEY));
        return true;
      });
  }
});

test("a gateway endpoint is checked through its models list", async () => {
  const raw = { provider: "openai-compatible", base_url: "https://models.example.com/v1", model: "vendor/model" };
  const setup = await settingsSetup(raw, { CODEHAWK_GATEWAY_TOKEN: KEY });
  const listed = fakeFetch({ "https://models.example.com/v1/models": { status: 200, body: { data: [{ id: "vendor/model" }] } } });
  await checkSetup({ setup, roles: ["pr_review"], fetch: listed.fetch, warn: () => {} });
  assert.equal((listed.calls[0]!.init.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
  const missing = fakeFetch({ "https://models.example.com/v1/models": { status: 200, body: { data: [{ id: "vendor/other" }] } } });
  await assert.rejects(checkSetup({ setup, roles: ["pr_review"], fetch: missing.fetch, warn: () => {} }),
    (error: unknown) => error instanceof SetupError && error.kind === "unknown_model" && error.model === "vendor/model");
  const noList = fakeFetch({ "https://models.example.com/v1/models": { status: 404 } });
  await checkSetup({ setup, roles: ["pr_review"], fetch: noList.fetch, warn: () => {} });
  const refused = fakeFetch({ "https://models.example.com/v1/models": { status: 401 } });
  await assert.rejects(checkSetup({ setup, roles: ["pr_review"], fetch: refused.fetch, warn: () => {} }),
    (error: unknown) => error instanceof SetupError && error.kind === "key_rejected" && error.secret === "CODEHAWK_GATEWAY_TOKEN");
});

test("Cloudflare gateways are not probed, and an inconclusive probe warns and lets the run continue", async () => {
  const cloudflare = await settingsSetup({ provider: "cloudflare", base_url: "https://gateway.ai.cloudflare.com/v1/a/b", upstream: "openai", model: "m" }, { CODEHAWK_GATEWAY_TOKEN: KEY });
  const none = fakeFetch({});
  await checkSetup({ setup: cloudflare, roles: ["pr_review"], fetch: none.fetch, warn: () => {} });
  assert.equal(none.calls.length, 0);
  const setup = await settingsSetup({ provider: "openai", model: "m" }, { CODEHAWK_OPENAI_API_KEY: KEY });
  for (const route of [{ status: 503 }, { status: 429 }, new TypeError("fetch failed")]) {
    const warnings: string[] = [];
    await checkSetup({ setup, roles: ["pr_review"], fetch: fakeFetch({ "https://api.openai.com/v1/models/m": route }).fetch, warn: (line: string) => { warnings.push(line); } });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^Code Hawk could not check the OpenAI key \(.+\)\. The run continues\.$/);
  }
});

test("a 401, 403 or 404 from the first real model call maps to the same setup errors", async () => {
  const { InferenceError } = await import("./inference.ts");
  const setup = await settingsSetup({ provider: "openai", model: "m" }, { CODEHAWK_OPENAI_API_KEY: KEY });
  assert.equal(setupErrorFrom(new InferenceError("x", 401, { role: "pr_review", profile: "default", kind: "http" }), setup)?.kind, "key_rejected");
  assert.equal(setupErrorFrom(new InferenceError("x", 404, { role: "pr_review", profile: "default", kind: "http" }), setup)?.kind, "unknown_model");
  assert.equal(setupErrorFrom(new InferenceError("x", 500, { role: "pr_review", profile: "default", kind: "http" }), setup), null);
  assert.equal(setupErrorFrom(new Error("other"), setup), null);
});

// ---------- messages ----------

test("each setup problem has one exact message that explains the fix", () => {
  const where = { path: PATH, branch: "main" };
  assert.equal(setupMessage(new SetupError("no_settings", {}), where), [
    "<!-- codehawk:setup -->",
    "**Code Hawk needs a provider and a model.** `.github/codehawk.json` on the default branch `main` does not name them.",
    "",
    "Add these two settings to the file on `main`:",
    "",
    "```json",
    "{ \"provider\": \"openai\", \"model\": \"your-model-id\" }",
    "```",
    "",
    "Then save the provider key as the repository or organisation secret `CODEHAWK_OPENAI_API_KEY`. Settings are read only from the default branch.",
  ].join("\n"));
  assert.equal(setupMessage(new SetupError("invalid_settings", { field: "caps.weekly" }), where), [
    "<!-- codehawk:setup -->",
    "**Code Hawk could not read its settings.** In `.github/codehawk.json` on `main`, the setting `caps.weekly` is not valid.",
    "",
    "Correct that setting on `main`. The settings reference lists every allowed value: https://codehawk.app/docs/reference/config/#models-and-spend-caps",
  ].join("\n"));
  assert.equal(setupMessage(new SetupError("invalid_settings", { field: "" }), where), [
    "<!-- codehawk:setup -->",
    "**Code Hawk could not read its settings.** `.github/codehawk.json` on `main` is not valid JSON.",
    "",
    "Correct the file on `main`. The settings reference lists every allowed value: https://codehawk.app/docs/reference/config/#models-and-spend-caps",
  ].join("\n"));
  assert.equal(setupMessage(new SetupError("missing_key", { provider: "anthropic", secret: "CODEHAWK_ANTHROPIC_API_KEY" }), where), [
    "<!-- codehawk:setup -->",
    "**Code Hawk has no key for Anthropic.** The settings on `main` use Anthropic, but the secret `CODEHAWK_ANTHROPIC_API_KEY` is empty or is not passed to the workflow.",
    "",
    "Save the key as a repository or organisation secret named `CODEHAWK_ANTHROPIC_API_KEY`, and pass it to the Code Hawk workflow under `secrets:`.",
  ].join("\n"));
  assert.equal(setupMessage(new SetupError("key_rejected", { provider: "openai-compatible", secret: "CODEHAWK_GATEWAY_TOKEN", status: 401 }), where), [
    "<!-- codehawk:setup -->",
    "**The OpenAI-compatible endpoint refused the key in `CODEHAWK_GATEWAY_TOKEN`.** It answered 401 when Code Hawk checked the key.",
    "",
    "Create a new key with the provider, save it as `CODEHAWK_GATEWAY_TOKEN`, and run the workflow again.",
  ].join("\n"));
  assert.equal(setupMessage(new SetupError("unknown_model", { provider: "openai", model: "gpt-5.6-sool", field: "model" }), where), [
    "<!-- codehawk:setup -->",
    "**The OpenAI API does not offer the model `gpt-5.6-sool` to this key.** It is set as `model` in `.github/codehawk.json` on `main`.",
    "",
    "Check the model id in the provider's model list, then correct `model` on `main`.",
  ].join("\n"));
});

test("setup messages never contain a key value", () => {
  for (const kind of ["no_settings", "invalid_settings", "missing_key", "key_rejected", "unknown_model"] as const) {
    const text = setupMessage(new SetupError(kind, { provider: "openai", secret: "CODEHAWK_OPENAI_API_KEY", model: "m", field: "model", status: 401 }), { path: PATH, branch: "main" });
    assert.ok(!text.includes(KEY));
    assert.ok(text.startsWith("<!-- codehawk:setup -->\n"));
  }
});

test("one setup comment per pull request: posted once, edited on later failures, deleted once fixed", async () => {
  const error = new SetupError("missing_key", { provider: "openai", secret: "CODEHAWK_OPENAI_API_KEY" });
  const body = setupMessage(error, { path: PATH, branch: "main" });
  const fresh = fakeGitHub({});
  await reportSetup({ github: fresh, repo, pull: 42, botLogin: "codehawk-app[bot]", body });
  assert.deepEqual(fresh.calls.map((c) => c.method), ["COMMENT"]);
  const existing = fakeGitHub({}, { comments: [{ id: 5, body: `${SETUP_MARKER}\nold`, user: { type: "Bot", login: "codehawk-app[bot]" } }] });
  await reportSetup({ github: existing, repo, pull: 42, botLogin: "codehawk-app[bot]", body });
  assert.deepEqual(existing.calls.map((c) => [c.method, c.path]), [["UPDATE", "5"]]);
  const fixed = fakeGitHub({}, { comments: [{ id: 5, body: `${SETUP_MARKER}\nold`, user: { type: "Bot", login: "codehawk-app[bot]" } }] });
  await reportSetup({ github: fixed, repo, pull: 42, botLogin: "codehawk-app[bot]", body: null });
  assert.deepEqual(fixed.calls.map((c) => [c.method, c.path]), [["DELETE", `/repos/${repo}/issues/comments/5`]]);
  const someoneElse = fakeGitHub({}, { comments: [{ id: 6, body: `${SETUP_MARKER}\nquoted`, user: { type: "User", login: "dev" } }] });
  await reportSetup({ github: someoneElse, repo, pull: 42, botLogin: "codehawk-app[bot]", body: null });
  assert.equal(someoneElse.calls.length, 0);
});

test("a pull request that edits the settings file gets a note and keeps the default-branch settings", () => {
  assert.equal(settingsEditNote(["src/a.ts", ".github/codehawk.json"], PATH, "main"),
    "This pull request changes `.github/codehawk.json`. Code Hawk reviewed it with the settings on `main`. The new settings apply after the change is merged.");
  assert.equal(settingsEditNote(["src/a.ts"], PATH, "main"), null);
});

test("job summaries for runs without a pull request carry the same message", () => {
  const body = setupMessage(new SetupError("no_settings", {}), { path: PATH, branch: "main" });
  const lines: string[] = [];
  setupSummary(body, { append: (text: string) => { lines.push(text); }, error: (text: string) => { lines.push(`ERROR ${text}`); } });
  assert.equal(lines[0], `${body}\n`);
  assert.equal(lines[1], "ERROR Code Hawk needs a provider and a model.");
});

test("compatible settings without prices use the default price ceiling", async () => {
  const { createInference } = await import("./inference.ts");
  const { createSpend } = await import("./gateway.ts");
  const spend = createSpend(null, { allowUncapped: true });
  const { config } = settingsToInference(parseSettings({ provider: "openai-compatible", base_url: "https://models.example.com/v1", model: "vendor/model" }));
  const client = createInference({ config, env: { CODEHAWK_GATEWAY_TOKEN: KEY }, spend, metadata: { source: "test", job: "settings" },
    fetch: async () => Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1000, completion_tokens: 1000 } }) });
  await client.complete({ role: "pr_review", prompt: "test" });
  assert.equal(spend.spent(), 0.06);
});

test("Google distinguishes an invalid API key from other 400 responses", async () => {
  const setup = await settingsSetup({ provider: "google", model: "m" }, { CODEHAWK_GOOGLE_API_KEY: KEY });
  for (const [body, kind] of [
    [{ error: { details: [{ reason: "API_KEY_INVALID" }] } }, "key_rejected"],
    [{ error: { message: "unrelated invalid argument" } }, "setup_check_failed"],
  ] as const) {
    await assert.rejects(checkSetup({ setup, roles: ["pr_review"], fetch: fakeFetch({ "https://generativelanguage.googleapis.com/v1beta/models/m": { status: 400, body } }).fetch }), (error: unknown) => {
      assert.ok(error instanceof SetupError);
      assert.equal(error.kind, kind);
      if (kind === "setup_check_failed") assert.ok(!setupMessage(error, { path: PATH, branch: "main" }).includes("refused the key"));
      return true;
    });
  }
});

for (const status of [403, 404, 500]) test(`a settings 404 with an unreadable contents root preserves ${status}`, async () => {
  const denied = Object.assign(new Error("Contents unavailable"), { status });
  const github = { async request(_method: string, path: string) {
    if (path === `/repos/${repo}`) return { status: 200, data: { default_branch: "main" } };
    if (path === `/repos/${repo}/contents/?ref=main`) throw denied;
    throw Object.assign(new Error("Not Found"), { status: 404 });
  } };
  await assert.rejects(resolveSetup({ github, repo, path: PATH, env: {} }), (error: unknown) => error === denied);
});
