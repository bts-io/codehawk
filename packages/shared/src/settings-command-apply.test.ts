import { describe, expect, it } from "vitest";
import { applySettingsCommand } from "./settings-file.ts";

// Contract #17: one settings command applied to the current settings document.
// The model catalog is the one #18 defines in model-catalog.ts.

const text = (doc: unknown) => `${JSON.stringify(doc, null, 2)}\n`;
const ok = (result: ReturnType<typeof applySettingsCommand>) => {
  if (!result.ok) throw new Error(`expected ok, got ${result.error} ${result.field ?? ""}`);
  return result;
};

describe("applySettingsCommand: model", () => {
  it("creates provider and model when there is no file, and warns that weekly confirmation now matches the finders", () => {
    const result = ok(applySettingsCommand(undefined, { kind: "model", provider: "openai", model: "gpt-5.6-sol" }));
    expect(result.document).toEqual({ provider: "openai", model: "gpt-5.6-sol" });
    expect(result.text).toBe(text({ provider: "openai", model: "gpt-5.6-sol" }));
    expect(result.warnings).toEqual(["same_confirm_model"]);
    expect(result.cleared).toEqual([]);
  });

  it("keeps every other key, its value and its position, and changes only the managed keys", () => {
    const existing = { _comment: "hi", provider: "openai", model: "gpt-5.6-luna", pr_review: { base_branches: ["main"] }, caps: { pr_review: 1 } };
    const result = ok(applySettingsCommand(existing, { kind: "model", provider: "openai", model: "gpt-5.6-sol" }));
    expect(Object.keys(result.document)).toEqual(["_comment", "provider", "model", "pr_review", "caps"]);
    expect(result.document).toEqual({ ...existing, model: "gpt-5.6-sol" });
    expect(existing.model).toBe("gpt-5.6-luna");
  });

  it("on the same connection keeps credential and reasoning_effort, and keeps price only when the model is unchanged", () => {
    const base = { provider: "openai", model: "gpt-5.6-sol", credential: 2, reasoning_effort: "high", price: { input: 1, output: 2 } };
    expect(ok(applySettingsCommand(base, { kind: "model", provider: "openai", model: "gpt-5.6-sol" })).document).toEqual(base);
    const { price: _price, ...rest } = base;
    expect(ok(applySettingsCommand(base, { kind: "model", provider: "openai", model: "gpt-5.6-luna" })).document).toEqual({ ...rest, model: "gpt-5.6-luna" });
  });

  it("a new connection drops base_url, upstream, credential, reasoning_effort and price, and clears unlocked job models the new provider does not list", () => {
    const existing = {
      provider: "cloudflare", model: "gpt-5.6-sol", base_url: "https://gateway.ai.cloudflare.com/v1/acct/gw", upstream: "openai", credential: 3, reasoning_effort: "low",
      jobs: {
        pr_review: { model: "gpt-5.6-luna", price: { input: 1, output: 1 } },
        pr_summary: { model: "claude-haiku-4-5", reasoning_effort: "low" },
        weekly_confirm: { provider: "google", model: "gemini-3.7-flash" },
      },
    };
    const result = ok(applySettingsCommand(existing, { kind: "model", provider: "anthropic", model: "claude-sonnet-5" }));
    expect(result.document).toEqual({
      provider: "anthropic", model: "claude-sonnet-5",
      jobs: { pr_summary: { model: "claude-haiku-4-5", reasoning_effort: "low" }, weekly_confirm: { provider: "google", model: "gemini-3.7-flash" } },
    });
    expect(result.cleared).toEqual(["pr_review"]);
    expect(result.warnings).toEqual([]);
  });

  it("deletes jobs when clearing leaves it empty", () => {
    const result = ok(applySettingsCommand({ provider: "openai", model: "gpt-5.6-sol", jobs: { pr_reply: { model: "gpt-5.6-luna" } } },
      { kind: "model", provider: "google", model: "gemini-3.7-flash" }));
    expect(result.document).toEqual({ provider: "google", model: "gemini-3.7-flash" });
    expect(result.cleared).toEqual(["pr_reply"]);
  });

  it("builds the Cloudflare gateway URL from the ids and checks the model against the upstream's list", () => {
    const change = { kind: "model", provider: "cloudflare", model: "claude-opus-5", cloudflare: { account_id: "acct_1", gateway_id: "gw-2", upstream: "anthropic" } } as const;
    const result = ok(applySettingsCommand({ provider: "openai", model: "gpt-5.6-sol" }, change));
    expect(result.document).toEqual({ provider: "cloudflare", model: "claude-opus-5", base_url: "https://gateway.ai.cloudflare.com/v1/acct_1/gw-2", upstream: "anthropic" });
    const wrong = applySettingsCommand(undefined, { ...change, model: "gpt-5.6-sol" });
    expect(wrong).toEqual({ ok: false, error: "unknown_model", field: "model", models: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5", "claude-opus-4-8", "claude-sonnet-4-6"] });
  });

  it("refuses a model the provider's list does not hold, and names the list", () => {
    expect(applySettingsCommand(undefined, { kind: "model", provider: "openai", model: "gpt-4o" }))
      .toEqual({ ok: false, error: "unknown_model", field: "model", models: ["gpt-5.6-sol", "gpt-5.6-luna"] });
    expect(applySettingsCommand(undefined, { kind: "model", provider: "openai", model: "GPT-5.6-SOL" })).toMatchObject({ ok: false, error: "unknown_model" });
  });

  it("refuses a provider change while an unlocked job has fallbacks that inherit the connection", () => {
    const existing = { provider: "openai", model: "gpt-5.6-sol", jobs: { pr_review: { fallbacks: [{ model: "gpt-5.6-luna" }] } } };
    expect(applySettingsCommand(existing, { kind: "model", provider: "google", model: "gemini-3.7-flash" }))
      .toEqual({ ok: false, error: "fallbacks_in_file", field: "jobs.pr_review.fallbacks" });
    expect(ok(applySettingsCommand(existing, { kind: "model", provider: "openai", model: "gpt-5.6-luna" })).document.jobs).toEqual(existing.jobs);
  });
});

describe("applySettingsCommand: job", () => {
  const base = { provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" } } };

  it("sets one job's model and appends a new role at the end of jobs", () => {
    const result = ok(applySettingsCommand(base, { kind: "job", role: "pr_review", model: "gpt-5.6-luna" }));
    expect(result.document).toEqual({ ...base, jobs: { weekly_confirm: { model: "gpt-5.6-luna" }, pr_review: { model: "gpt-5.6-luna" } } });
    expect(Object.keys(result.document.jobs as object)).toEqual(["weekly_confirm", "pr_review"]);
    expect(result.warnings).toEqual([]);
  });

  it("drops a job's price when its model changes and keeps its other keys", () => {
    const existing = { provider: "openai", model: "gpt-5.6-sol", jobs: { pr_review: { model: "gpt-5.6-sol", reasoning_effort: "high", price: { input: 1, output: 1 } } } };
    expect(ok(applySettingsCommand(existing, { kind: "job", role: "pr_review", model: "gpt-5.6-luna" })).document.jobs)
      .toEqual({ pr_review: { model: "gpt-5.6-luna", reasoning_effort: "high" } });
  });

  it("default removes the job's model and price, then the entry and jobs when empty", () => {
    const existing = { provider: "openai", model: "gpt-5.6-sol", jobs: { pr_review: { model: "gpt-5.6-luna", price: { input: 1, output: 1 } } } };
    expect(ok(applySettingsCommand(existing, { kind: "job", role: "pr_review", model: null })).document).toEqual({ provider: "openai", model: "gpt-5.6-sol" });
    const kept = { provider: "openai", model: "gpt-5.6-sol", jobs: { pr_review: { model: "gpt-5.6-luna", reasoning_effort: "low" } } };
    expect(ok(applySettingsCommand(kept, { kind: "job", role: "pr_review", model: null })).document.jobs).toEqual({ pr_review: { reasoning_effort: "low" } });
  });

  it("needs a top-level provider first", () => {
    expect(applySettingsCommand(undefined, { kind: "job", role: "pr_review", model: "gpt-5.6-sol" })).toEqual({ ok: false, error: "no_provider", field: "provider" });
    expect(applySettingsCommand({ caps: { pr_review: 1 } }, { kind: "job", role: "pr_review", model: null })).toEqual({ ok: false, error: "no_provider", field: "provider" });
  });

  it("refuses a role whose entry sets its own provider", () => {
    const existing = { provider: "openai", model: "gpt-5.6-sol", jobs: { pr_reply: { provider: "google", model: "gemini-3.7-flash" } } };
    expect(applySettingsCommand(existing, { kind: "job", role: "pr_reply", model: "gpt-5.6-luna" })).toEqual({ ok: false, error: "job_not_editable", field: "jobs.pr_reply" });
    expect(applySettingsCommand(existing, { kind: "job", role: "pr_reply", model: null })).toEqual({ ok: false, error: "job_not_editable", field: "jobs.pr_reply" });
  });

  it("refuses a model outside the top-level provider's list, and has no list for openai-compatible", () => {
    expect(applySettingsCommand(base, { kind: "job", role: "pr_review", model: "claude-opus-5" }))
      .toEqual({ ok: false, error: "unknown_model", field: "jobs.pr_review.model", models: ["gpt-5.6-sol", "gpt-5.6-luna"] });
    const compatible = { provider: "openai-compatible", base_url: "https://llm.example.com/v1", model: "local-1" };
    expect(applySettingsCommand(compatible, { kind: "job", role: "pr_review", model: "gpt-5.6-sol" })).toEqual({ ok: false, error: "no_model_list", field: "provider" });
  });

  it("refuses weekly_confirm on the same model as a weekly finder, and warns when another change makes them equal", () => {
    expect(applySettingsCommand(base, { kind: "job", role: "weekly_confirm", model: "gpt-5.6-sol" }))
      .toEqual({ ok: false, error: "same_confirm_model", field: "jobs.weekly_confirm.model" });
    const result = ok(applySettingsCommand(base, { kind: "job", role: "weekly_bug", model: "gpt-5.6-luna" }));
    expect(result.warnings).toEqual(["same_confirm_model"]);
  });
});

describe("applySettingsCommand: cap", () => {
  it("sets a cap, keeps caps in the CAP_JOBS order and appends caps when absent", () => {
    const result = ok(applySettingsCommand({ provider: "openai", model: "gpt-5.6-sol", caps: { weekly: 3, pr_review: 1 } }, { kind: "cap", job: "pr_reply", value: 0.5 }));
    expect(Object.keys(result.document.caps as object)).toEqual(["pr_review", "pr_reply", "weekly"]);
    expect(result.document.caps).toEqual({ pr_review: 1, pr_reply: 0.5, weekly: 3 });
    expect(result.warnings).toEqual([]);
    const fresh = ok(applySettingsCommand({ _comment: "x" }, { kind: "cap", job: "flows", value: 2 }));
    expect(fresh.text).toBe(text({ _comment: "x", caps: { flows: 2 } }));
  });

  it("none writes null, which means no cap, and works on any valid provider including openai-compatible", () => {
    const compatible = { provider: "openai-compatible", base_url: "https://llm.example.com/v1", model: "local-1", caps: { pr_review: 1 } };
    expect(ok(applySettingsCommand(compatible, { kind: "cap", job: "pr_review", value: null })).document).toEqual({ ...compatible, caps: { pr_review: null } });
  });

});

describe("applySettingsCommand: refusals that protect the file", () => {
  it("refuses a document that is not a plain object", () => {
    for (const existing of [null, [], "text", 3]) {
      expect(applySettingsCommand(existing, { kind: "cap", job: "pr_review", value: 1 })).toEqual({ ok: false, error: "not_an_object" });
    }
  });

  it("refuses a file that holds a key, token or secret name the schema does not know", () => {
    expect(applySettingsCommand({ api_key: "sk-123" }, { kind: "cap", job: "pr_review", value: 1 })).toEqual({ ok: false, error: "invalid_settings", field: "api_key" });
    expect(applySettingsCommand({ gateway_token: "x" }, { kind: "cap", job: "pr_review", value: 1 })).toEqual({ ok: false, error: "invalid_settings", field: "gateway_token" });
  });

  it("refuses when the managed keys would fail SettingsSchema, naming the path", () => {
    expect(applySettingsCommand({ provider: "bogus", model: "m" }, { kind: "cap", job: "pr_review", value: 1 })).toEqual({ ok: false, error: "invalid_settings", field: "provider" });
    expect(applySettingsCommand({ caps: { pr_review: 1, extra: 2 } }, { kind: "cap", job: "pr_review", value: 2 })).toEqual({ ok: false, error: "invalid_settings", field: "caps.extra" });
  });

  it("only ever adds the managed keys it was asked to change", () => {
    const existing = { _comment: "c", weekly: { areas: [] } };
    const result = ok(applySettingsCommand(existing, { kind: "model", provider: "google", model: "gemini-3.7-flash" }));
    expect(Object.keys(result.document)).toEqual(["_comment", "weekly", "provider", "model"]);
  });
});
