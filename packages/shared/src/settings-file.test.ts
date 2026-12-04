import { describe, expect, it } from "vitest";
import { applySetupForm, formFromSettings, serializeSettings, SETTINGS_PATH, SETTINGS_MAX_BYTES } from "./settings-file.ts";
import { MODEL_CATALOG, SETUP_PROVIDERS, modelsFor } from "./model-catalog.ts";

const CONFIRM = { weekly_confirm: { model: "gpt-5.6-luna" } };
const base = { provider: "openai", model: "gpt-5.6-sol", jobs: CONFIRM, caps: {} };

describe("model catalog", () => {
  it("lists the four page providers and resolves cloudflare by upstream", () => {
    expect(SETUP_PROVIDERS).toEqual(["openai", "anthropic", "google", "cloudflare"]);
    expect(modelsFor("cloudflare", "anthropic")).toEqual(MODEL_CATALOG.anthropic);
    expect(modelsFor("openai-compatible")).toEqual([]);
    expect(modelsFor("nope")).toEqual([]);
  });
});

describe("applySetupForm", () => {
  it("writes a new file with the managed keys in order", () => {
    const result = applySetupForm(undefined, { ...base, jobs: { ...CONFIRM, pr_review: { model: "gpt-5.6-luna" } }, caps: { weekly: 3, pr_review: 1, flows: null } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document).toEqual({ provider: "openai", model: "gpt-5.6-sol", jobs: { ...CONFIRM, pr_review: { model: "gpt-5.6-luna" } }, caps: { pr_review: 1, weekly: 3, flows: null } });
    expect(Object.keys(result.document.caps as object)).toEqual(["pr_review", "weekly", "flows"]);
    expect(result.text).toBe(`${JSON.stringify(result.document, null, 2)}\n`);
  });

  it("keeps every other key and its order", () => {
    const existing = { project: "Widgets", provider: "openai", model: "gpt-5.6-luna", pr_review: { rules: ["x"] }, weekly: { max_usd: 2 } };
    const result = applySetupForm(existing, base);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.document)).toEqual(["project", "provider", "model", "pr_review", "weekly", "jobs"]);
    expect(result.document.pr_review).toEqual({ rules: ["x"] });
    expect(result.document.weekly).toEqual({ max_usd: 2 });
  });

  it("drops connection fields when the provider changes and keeps them when it does not", () => {
    const existing = { provider: "openai-compatible", base_url: "https://models.example.com/v1", model: "vendor/x", credential: 3, reasoning_effort: "low", price: { input: 1, output: 2 } };
    const changed = applySetupForm(existing, { ...base, provider: "anthropic", model: "claude-sonnet-5", jobs: { weekly_confirm: { model: "claude-opus-5" } } });
    expect(changed.ok && changed.document).toEqual({ provider: "anthropic", model: "claude-sonnet-5", jobs: { weekly_confirm: { model: "claude-opus-5" } } });
    const same = applySetupForm({ provider: "openai", model: "gpt-5.6-sol", credential: 2, reasoning_effort: "high", price: { input: 1, output: 2 } }, base);
    expect(same.ok && same.document).toEqual({ provider: "openai", model: "gpt-5.6-sol", credential: 2, reasoning_effort: "high", price: { input: 1, output: 2 }, jobs: CONFIRM });
    const newModel = applySetupForm({ provider: "openai", model: "gpt-5.6-sol", price: { input: 1, output: 2 } }, { ...base, model: "gpt-5.6-luna", jobs: { weekly_confirm: { model: "gpt-5.6-sol" } } });
    expect(newModel.ok && newModel.document).toEqual({ provider: "openai", model: "gpt-5.6-luna", jobs: { weekly_confirm: { model: "gpt-5.6-sol" } } });
  });

  it("changes a cap on a custom provider without changing file-only settings", () => {
    const existing = {
      provider: "openai-compatible", model: "vendor/x", base_url: "https://models.example.com/v1",
      credential: 3, reasoning_effort: "low", price: { input: 1, output: 2 },
      jobs: {
        pr_review: { model: "vendor/y", price: { input: 2, output: 4 }, fallbacks: [{ model: "vendor/z" }] },
        pr_reply: { provider: "google", model: "gemini-3.7-flash" },
      },
      caps: { pr_reply: 0.1, pr_review: 2 },
    };
    const display = formFromSettings(existing);
    expect(display).toMatchObject({ connection: "custom", locked_roles: ["pr_reply"], form: { provider: existing.provider, model: existing.model, caps: existing.caps } });
    const saved = applySetupForm(existing, { connection: "custom", jobs: {}, caps: { pr_review: 2.5, pr_reply: 0.1 } });
    expect(saved.ok && saved.text).toBe(serializeSettings({ ...existing, caps: { pr_reply: 0.1, pr_review: 2.5 } }));
    expect(applySetupForm(existing, { connection: "custom", jobs: { pr_review: { model: "gpt-5.6-sol" } }, caps: {} }))
      .toEqual({ ok: false, error: "job_not_editable", field: "jobs.pr_review.model" });
  });

  it("keeps an unlisted default model and validates changes to jobs on its catalog provider", () => {
    const existing = {
      provider: "cloudflare", model: "claude-new", base_url: "https://gateway.ai.cloudflare.com/v1/acc/gw/",
      upstream: "anthropic", credential: 2, price: { input: 1, output: 2 },
      jobs: {
        pr_review: { model: "claude-sonnet-5", price: { input: 1, output: 2 } },
        pr_summary: { model: "claude-opus-5", reasoning_effort: "low" },
        pr_reply: { provider: "google", model: "gemini-3.7-flash" },
      },
    };
    expect(formFromSettings(existing)).toMatchObject({ connection: "custom" });
    const keep = { connection: "custom", caps: {} };
    const saved = applySetupForm(existing, { ...keep, jobs: { pr_review: { model: "claude-opus-5" }, pr_summary: { model: null } } });
    expect(saved.ok && saved.document).toEqual({
      ...existing,
      jobs: { ...existing.jobs, pr_review: { model: "claude-opus-5" }, pr_summary: { reasoning_effort: "low" } },
    });
    expect(applySetupForm(existing, { ...keep, jobs: { pr_review: { model: "gpt-5.6-sol" } } }))
      .toEqual({ ok: false, error: "unknown_model", field: "jobs.pr_review.model" });
    expect(applySetupForm(existing, { ...keep, jobs: { pr_reply: { model: "gemini-3.5-flash-lite" } } }))
      .toEqual({ ok: false, error: "job_not_editable", field: "jobs.pr_reply.model" });
  });

  it("takes the kept connection only from an existing file and still validates the result", () => {
    const existing = { provider: "openai-compatible", model: "vendor/x", base_url: "https://models.example.com/v1", credential: 2 };
    const keep = { connection: "custom", jobs: {}, caps: { pr_review: 2.5 } };
    for (const fields of [{ base_url: "https://other.example.com" }, { credential: 4 }, { provider: "openai" }, { model: "other" }]) {
      expect(applySetupForm(existing, { ...keep, ...fields })).toMatchObject({ ok: false, error: "invalid_form" });
    }
    expect(applySetupForm(undefined, keep)).toMatchObject({ ok: false, error: "invalid_form" });
    expect(applySetupForm({ ...existing, credential: 9 }, keep)).toEqual({ ok: false, error: "invalid_settings", field: "credential" });
  });

  it("builds the Cloudflare gateway URL from its fields", () => {
    const result = applySetupForm(undefined, { ...base, provider: "cloudflare", model: "claude-opus-5", cloudflare: { account_id: "acc_1", gateway_id: "review", upstream: "anthropic" }, jobs: { weekly_confirm: { model: "claude-sonnet-5" } } });
    expect(result.ok && result.document).toEqual({ provider: "cloudflare", model: "claude-opus-5", base_url: "https://gateway.ai.cloudflare.com/v1/acc_1/review", upstream: "anthropic", jobs: { weekly_confirm: { model: "claude-sonnet-5" } } });
  });

  it("refuses cloudflare fields that do not match the gateway pattern, or fields on other providers", () => {
    expect(applySetupForm(undefined, { ...base, provider: "cloudflare", model: "claude-opus-5", cloudflare: { account_id: "../x", gateway_id: "r", upstream: "anthropic" } })).toMatchObject({ ok: false, error: "invalid_form" });
    expect(applySetupForm(undefined, { ...base, cloudflare: { account_id: "a", gateway_id: "r", upstream: "openai" } })).toMatchObject({ ok: false, error: "invalid_form" });
    expect(applySetupForm(undefined, { ...base, provider: "cloudflare", model: "claude-opus-5" })).toMatchObject({ ok: false, error: "invalid_form" });
  });

  it("refuses models outside the provider's list, naming the field", () => {
    expect(applySetupForm(undefined, { ...base, model: "claude-opus-5" })).toEqual({ ok: false, error: "unknown_model", field: "model" });
    expect(applySetupForm(undefined, { ...base, jobs: { ...CONFIRM, weekly_bug: { model: "made-up" } } })).toEqual({ ok: false, error: "unknown_model", field: "jobs.weekly_bug.model" });
  });

  it("refuses provider values the page does not offer, unknown keys and model keys", () => {
    expect(applySetupForm(undefined, { ...base, provider: "openai-compatible" })).toMatchObject({ ok: false, error: "invalid_form" });
    expect(applySetupForm(undefined, { ...base, api_key: "sk-1" })).toMatchObject({ ok: false, error: "invalid_form" });
    expect(applySetupForm(undefined, { ...base, jobs: { ...CONFIRM, not_a_role: { model: "gpt-5.6-sol" } } })).toMatchObject({ ok: false, error: "invalid_form" });
  });

  it("validates caps", () => {
    for (const bad of [0, -1, 10001, Number.NaN, "1"]) {
      expect(applySetupForm(undefined, { ...base, caps: { weekly: bad } })).toMatchObject({ ok: false, error: "invalid_form", field: "caps.weekly" });
    }
    expect(applySetupForm(undefined, { ...base, caps: { weekly: 10000 } }).ok).toBe(true);
  });

  it("keeps locked jobs untouched and refuses editing them", () => {
    const locked = { provider: "google", model: "gemini-3.7-flash", fallbacks: [{ model: "gemini-3.5-flash-lite" }] };
    const existing = { provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: locked, pr_review: { model: "gpt-5.6-luna", reasoning_effort: "low" } } };
    const kept = applySetupForm(existing, { ...base, jobs: { pr_review: { model: "gpt-5.6-luna" } } });
    // weekly_confirm is locked here, so the confirmation rule is not checked.
    expect(kept.ok && kept.document.jobs).toEqual({ weekly_confirm: locked, pr_review: { model: "gpt-5.6-luna", reasoning_effort: "low" } });
    expect(applySetupForm(existing, { ...base, jobs: { weekly_confirm: { model: "gpt-5.6-luna" } } })).toEqual({ ok: false, error: "job_not_editable", field: "jobs.weekly_confirm.model" });
  });

  it("removes job models the form leaves out and empty sections", () => {
    const existing = { provider: "openai", model: "gpt-5.6-sol", jobs: { pr_review: { model: "gpt-5.6-luna" }, pr_reply: { model: "gpt-5.6-luna", reasoning_effort: "low" } }, caps: { weekly: 3 } };
    const result = applySetupForm(existing, base);
    expect(result.ok && result.document).toEqual({ provider: "openai", model: "gpt-5.6-sol", jobs: { pr_reply: { reasoning_effort: "low" }, ...CONFIRM } });
    const confirmLocked = { provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { provider: "google", model: "gemini-3.7-flash" } } };
    expect(applySetupForm(confirmLocked, { ...base, jobs: {} }).ok && (applySetupForm(confirmLocked, { ...base, jobs: {} }) as { document: unknown }).document)
      .toEqual({ provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { provider: "google", model: "gemini-3.7-flash" } } });
  });

  it("refuses the same model for weekly confirmation and a weekly finder", () => {
    expect(applySetupForm(undefined, { ...base, jobs: {} })).toEqual({ ok: false, error: "same_confirm_model", field: "jobs.weekly_confirm.model" });
    expect(applySetupForm(undefined, base)).toMatchObject({ ok: true });
    expect(applySetupForm(undefined, { ...base, jobs: { weekly_confirm: { model: "gpt-5.6-sol" }, weekly_security: { model: "gpt-5.6-luna" }, weekly_bug: { model: "gpt-5.6-luna" } } }))
      .toEqual({ ok: true, document: expect.any(Object), text: expect.any(String) });
    expect(applySetupForm(undefined, { ...base, jobs: { weekly_confirm: { model: "gpt-5.6-luna" }, weekly_bug: { model: "gpt-5.6-luna" } } }))
      .toEqual({ ok: false, error: "same_confirm_model", field: "jobs.weekly_confirm.model" });
    expect(applySetupForm(undefined, { ...base, jobs: { weekly_security: { model: "gpt-5.6-luna" } } }))
      .toEqual({ ok: false, error: "same_confirm_model", field: "jobs.weekly_confirm.model" });
  });

  it("refuses a file that is not an object", () => {
    expect(applySetupForm([], base)).toEqual({ ok: false, error: "not_an_object" });
    expect(applySetupForm("x", base)).toEqual({ ok: false, error: "not_an_object" });
  });

  it("refuses a result the settings schema rejects", () => {
    const existing = { provider: "openai", model: "gpt-5.6-sol", jobs: { pr_review: { reasoning_effort: "extreme" } } };
    expect(applySetupForm(existing, base)).toMatchObject({ ok: false, error: "invalid_settings" });
  });
});

describe("formFromSettings and serializeSettings", () => {
  it("maps a file to the form and lists locked roles", () => {
    const existing = {
      provider: "cloudflare", model: "claude-opus-5", base_url: "https://gateway.ai.cloudflare.com/v1/acc/gw", upstream: "anthropic",
      jobs: { pr_review: { model: "claude-sonnet-5" }, weekly_confirm: { provider: "google", model: "gemini-3.7-flash" } }, caps: { weekly: 2 },
    };
    expect(formFromSettings(existing)).toEqual({
      form: { provider: "cloudflare", model: "claude-opus-5", cloudflare: { account_id: "acc", gateway_id: "gw", upstream: "anthropic" }, jobs: { pr_review: { model: "claude-sonnet-5" } }, caps: { weekly: 2 } },
      locked_roles: ["weekly_confirm"], editable: true, reason: null,
    });
  });

  it("handles a missing file and a non-object", () => {
    expect(formFromSettings(undefined)).toEqual({ form: null, locked_roles: [], editable: true, reason: null });
    expect(formFromSettings([1])).toEqual({ form: null, locked_roles: [], editable: false, reason: "not_an_object" });
  });

  it("serialises with two spaces and a final newline", () => {
    expect(serializeSettings({ a: 1 })).toBe('{\n  "a": 1\n}\n');
    expect(SETTINGS_PATH).toBe(".github/codehawk.json");
    expect(SETTINGS_MAX_BYTES).toBe(65536);
  });
});
