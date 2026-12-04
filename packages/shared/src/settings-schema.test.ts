import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CAP_JOBS, PROVIDERS, ROLES, SETTINGS_KEYS, SETTINGS_SECRETS, SettingsSchema, endpoint } from "./settings-schema.ts";

describe("shared settings schema", () => {
  it("exports the same lists the action used", () => {
    expect(SETTINGS_KEYS).toEqual(["provider", "model", "base_url", "upstream", "credential", "reasoning_effort", "price", "jobs", "caps"]);
    expect(PROVIDERS).toEqual(["openai", "anthropic", "google", "openai-compatible", "cloudflare"]);
    expect(CAP_JOBS).toEqual(["pr_review", "pr_reply", "weekly", "fix_issues", "fix_issues_per_issue", "flows"]);
    expect(ROLES).toHaveLength(10);
    expect(SETTINGS_SECRETS.cloudflare).toBe("CODEHAWK_GATEWAY_TOKEN");
    expect(SettingsSchema.safeParse({ provider: "openai", model: "gpt-5.6-sol" }).success).toBe(true);
  });

  it("has no node: imports so the Worker can bundle it", () => {
    const source = readFileSync(new URL("./settings-schema.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from\s+["']node:/);
  });

  it("keeps the endpoint policy, including IPv4 refusal", () => {
    expect(endpoint("https://models.example.com/v1/")).toBe("https://models.example.com/v1");
    for (const bad of ["https://1.2.3.4/v1", "https://0x7f.1/v1", "https://127.1/v1", "https://[::1]/v1", "http://models.example.com", "https://localhost/v1", "https://a.internal/v1", "https://u:p@models.example.com/v1"]) {
      expect(endpoint(bad)).toBeNull();
    }
  });

  it("is the only copy: the action imports it from shared", () => {
    const action = new URL("../../action/src/", import.meta.url);
    expect(() => readFileSync(new URL("schemas/settings.ts", action))).toThrow();
    expect(readFileSync(new URL("settings.ts", action), "utf8")).toMatch(/import \{ SettingsSchema, [^\n]* from "@codehawk\/shared";/);
  });
});
