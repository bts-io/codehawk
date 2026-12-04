import { test } from "vitest";
import assert from "node:assert/strict";
import { ConfigError, resolveConfig } from "./config.ts";
import { parseSettings, settingsToInference, SettingsError } from "./settings.ts";
import { ROLES as roles, SettingsSchema } from "@codehawk/shared";
import { config, ROLES, env } from "../../../test/fixtures/inference.ts";

test("trusted schema supports all five built-in connections and all ten roles", async () => {
  const out = settingsToInference(parseSettings({
    provider: "openai", model: "m",
    jobs: {
      pr_summary: { provider: "anthropic", model: "m" },
      pr_reply: { provider: "google", model: "m" },
      flows_driver: { provider: "openai-compatible", base_url: "https://models.example.com/v1/", model: "m" },
      flows_plan: { provider: "cloudflare", base_url: "https://gateway.ai.cloudflare.com/v1/acct/review", upstream: "openai", model: "m" },
    },
  })).config;
  assert.deepEqual(roles, ROLES);
  assert.deepEqual(Object.values(out.connections).map((c) => c.type).sort(), ["openai", "anthropic", "google", "openai-compatible", "cloudflare"].sort());
  for (const role of ROLES) assert.deepEqual(out.roles[role]!.fallbacks, []);
  assert.equal(out.connections.compatible_1!.base_url, "https://models.example.com/v1");
});

test("one default direct profile needs no Cloudflare config or conventional provider variables", async () => {
  const { config: mapped } = settingsToInference(parseSettings({ provider: "openai", model: "arbitrary-model" }));
  assert.deepEqual(mapped.connections, { openai: { type: "openai", secret: "CODEHAWK_OPENAI_API_KEY" } });
  assert.equal(mapped.profiles.default!.model, "arbitrary-model");
});

test("trusted JSON is copied and recursively frozen without retaining secret environment values", async () => {
  const raw = { provider: "openai", model: "gpt-5.6-luna" };
  const out = settingsToInference(parseSettings(raw)).config;
  raw.model = "changed";
  assert.equal(out.profiles.default!.model, "gpt-5.6-luna");
  assert.ok(Object.isFrozen(out) && Object.isFrozen(out.profiles.default) && Object.isFrozen(out.roles.pr_review!.fallbacks));
  for (const value of Object.values(env)) assert.ok(!JSON.stringify(out).includes(value));
});

test("all schema levels reject unknown fields, unknown references and prototype names", () => {
  const settings = { provider: "openai", model: "default-model" };

  // The action projects route fields before parsing. The repository config rejects unknown top-level keys.
  for (const extra of [
    { extra: true }, { plugins: [] }, { version: 2 }, { default_profile: "missing" }, { headers: { authorization: "ignored" } },
  ]) {
    assert.throws(() => resolveConfig({ ...settings, ...extra }), ConfigError);
    assert.equal(SettingsSchema.safeParse({ ...settings, ...extra }).success, false);
  }

  const cases: [string, Record<string, unknown>][] = [
    ["model", { model: undefined }],
    ["base_url", { base_url: "https://models.example.com/v1" }],
    ["upstream", { upstream: "openai" }],
    ["credential", { credential: "OPENAI_API_KEY" }],
    ["credential", { credential: 0 }],
    ["credential", { credential: 9 }],
    ["model", { model: "" }],
    ["model", { model: "model\r\nheader" }],
    ["reasoning_effort", { reasoning_effort: "unbounded" }],
    ["jobs.pr_review.base_url", { jobs: { pr_review: { provider: "openai", base_url: "https://models.example.com/v1" } } }],
    ["jobs.pr_review.headers", { jobs: { pr_review: { headers: { authorization: "ignored" } } } }],
    ["jobs.pr_review.connection", { jobs: { pr_review: { connection: "missing" } } }],
    ["jobs.pr_review.profile", { jobs: { pr_review: { profile: "missing" } } }],
    ["jobs.unknown_role", { jobs: { unknown_role: { model: "review-model" } } }],
    ["jobs.pr_review.fallbacks.0.model", { jobs: { pr_review: { fallbacks: [{}] } } }],
    ["jobs.pr_review.fallbacks.0.profile", { jobs: { pr_review: { fallbacks: [{ model: "fallback-model", profile: "missing" }] } } }],
    ["jobs.pr_review.fallbacks.0.profile", { jobs: { pr_review: { fallbacks: [{ model: "fallback-model", profile: "pr_review" }] } } }],
    ["jobs.pr_review.endpoint", { jobs: { pr_review: { endpoint: "https://models.example.com/v1" } } }],
  ];
  for (const [field, extra] of cases) {
    assert.throws(() => parseSettings({ ...settings, ...extra }),
      (error: unknown) => error instanceof SettingsError && error.path === field, field);
  }

  for (const name of ["__proto__", "prototype", "constructor"]) {
    const job = { [name]: { model: "review-model" } };
    assert.equal(SettingsSchema.safeParse({ ...settings, ...job }).success, false, name);
    assert.throws(() => resolveConfig({ ...settings, ...job }), ConfigError, name);
    assert.throws(() => parseSettings({ ...settings, jobs: job }),
      (error: unknown) => error instanceof SettingsError && error.path === `jobs.${name}`, name);
  }
});

test("endpoint policy refuses credentials, redirects by URL, insecure/local hosts and ambiguous paths", async () => {
  for (const base_url of ["http://models.example/v1", "https://user:pass@models.example/v1", "https://models.example/v1?key=x",
    "https://models.example/v1#frag", "https://localhost/v1", "https://a.local/v1", "https://a.internal/v1",
    "https://127.0.0.1/v1", "https://[::1]/v1", "https://169.254.169.254/v1", "https://models.example:8443/v1",
    "https://models.example/a/../v1", "https://models.example/%2e%2e/v1", "https://models.example\\evil/v1", "https://models.example/v1\n"]) {
    assert.throws(() => parseSettings({ provider: "openai-compatible", model: "m", base_url }), SettingsError, base_url);
  }
});

test("price overrides require positive finite numeric input/output rates and no unknown keys", async () => {
  const price = { input: 0.01, output: 0.02 };
  assert.deepEqual(parseSettings({ provider: "openai", model: "m", price }).price, price);
  for (const price of [{ input: -1, output: 1 }, { input: 0, output: 1 }, { input: "1", output: 2 }, { input: Infinity, output: 2 }, { input: 1 }, { input: 1, output: 2, cached: 0 }]) {
    assert.throws(() => parseSettings({ provider: "openai", model: "m", price }), SettingsError);
  }
});

test("schema has bounded profile/connection/role chains and rejects non-record values", () => {
  const settings = { provider: "openai", model: "default-model" };
  for (const value of [null, [], "{}"]) {
    assert.throws(() => parseSettings(value), SettingsError);
    assert.throws(() => parseSettings({ ...settings, jobs: value }), SettingsError);
    assert.throws(() => parseSettings({ ...settings, jobs: { pr_review: value } }), SettingsError);
    assert.throws(() => parseSettings({ ...settings, jobs: { pr_review: { fallbacks: [value] } } }), SettingsError);
  }

  // Inline routes bound the generated profiles and connections by the fixed role list and fallbacks per role.
  const route = (name: string) => ({ provider: "openai-compatible", model: name, base_url: `https://models.example.com/v1/${name}` });
  const jobs = Object.fromEntries(ROLES.map((role) => [role, {
    ...route(role),
    fallbacks: Array.from({ length: 8 }, (_, index) => route(`${role}-${index}`)),
  }]));
  const { config: mapped } = settingsToInference(parseSettings({ ...settings, jobs }));
  assert.deepEqual(Object.keys(mapped.roles), ROLES);
  const maxRoutes = 1 + ROLES.length * 9;
  assert.equal(Object.keys(mapped.profiles).length, maxRoutes);
  assert.equal(Object.keys(mapped.connections).length, maxRoutes);
  for (const [role, chain] of Object.entries(mapped.roles)) {
    const job = jobs[role]!;
    assert.equal(mapped.profiles[chain.profile]!.model, job.model);
    assert.deepEqual(chain.fallbacks.map((name) => mapped.profiles[name]!.model), job.fallbacks.map(({ model }) => model));
  }

  assert.throws(() => parseSettings({ ...settings, jobs: { ...jobs, unknown_role: route("extra") } }),
    (error: unknown) => error instanceof SettingsError && error.path === "jobs.unknown_role");
  const prReview = jobs.pr_review!;
  assert.throws(() => parseSettings({
    ...settings, jobs: { ...jobs, pr_review: { ...prReview, fallbacks: [...prReview.fallbacks, route("ninth")] } },
  }), (error: unknown) => error instanceof SettingsError && error.path === "jobs.pr_review.fallbacks");
  assert.throws(() => parseSettings({
    ...settings, jobs: { pr_review: { fallbacks: [{ ...route("first"), fallbacks: [route("nested")] }] } },
  }), (error: unknown) => error instanceof SettingsError && error.path === "jobs.pr_review.fallbacks.0.fallbacks");
});

test("missing or malformed trusted JSON does not quote its contents or read repository fields", async () => {
  for (const raw of [{ inference: config() }, { connections: config().connections }, { profiles: config().profiles }, { pr_review: { endpoint: "https://evil.example" } }]) {
    assert.throws(() => resolveConfig(raw), /Unknown config key/);
  }
});

test("old public repository model and reasoning fields require migration to trusted profiles", () => {
  for (const raw of [{ pr_review: { model: "redirect-me" } }, { pr_review: { reasoning_effort: "high" } },
    { weekly: { security_model: "a" } }, { weekly: { bug_model: "b" } }, { weekly: { confirm_fallback_model: "c" } },
    { fix_issues: { model: "a" } }, { fix_issues: { reasoning_effort: "low" } }]) {
    assert.throws(() => resolveConfig(raw), /Unknown config key/);
  }
});


test("non-string fallback entries report the fallbacks field exactly", async () => {
  for (const fallbacks of [[42], [{ model: "second" }, null], [false], ["secondary"], [[]]]) {
    assert.throws(() => parseSettings({ provider: "openai", model: "m", jobs: { pr_review: { fallbacks } } }),
      (error: unknown) => error instanceof SettingsError && /^jobs\.pr_review\.fallbacks\.\d+$/.test(error.path));
  }
});
