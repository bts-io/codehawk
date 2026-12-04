import type { InferenceOptions } from "../../packages/action/src/inference.ts";
import type { Message, TransportResponse } from "../../packages/action/src/gateway.ts";
import type { InferenceConfig, RoleSetting } from "../../packages/action/src/inference-config.ts";
interface FixtureConfig extends Omit<InferenceConfig, "roles"> {
  roles: Record<string, Omit<RoleSetting, "fallbacks"> & { fallbacks?: string[] }>;
}
export interface RecordedCall { url: string; init: RequestInit; headers: Record<string, string>; body: { model?: string; messages?: Message[]; [key: string]: unknown } }
export type RecordedResponse = TransportResponse | Error | ((call: RecordedCall) => TransportResponse | Promise<TransportResponse>);
import assert from "node:assert/strict";
import { createSpend } from "../../packages/action/src/gateway.ts";

export const ROLES = ["pr_review", "pr_summary", "pr_reply", "weekly_security", "weekly_bug", "weekly_confirm", "fix_issues", "flows_plan", "flows_driver", "flows_diagnosis"];
export const metadata = { source: "codehawk", job: "contract-test" };
// Synthetic slot values, never credentials from the host.
export const env = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`CODEHAWK_CREDENTIAL_${i + 1}`, `fixture-slot-${i + 1}`]));

export function config(): FixtureConfig {
  return {
    connections: {
      direct: { type: "openai", secret: "CODEHAWK_CREDENTIAL_1" },
      messages: { type: "anthropic", secret: "CODEHAWK_CREDENTIAL_2" },
      generate: { type: "google", secret: "CODEHAWK_CREDENTIAL_3" },
      compatible: { type: "openai-compatible", base_url: "https://models.example.com/v1", secret: "CODEHAWK_CREDENTIAL_4" },
      gateway: { type: "cloudflare", account_id: "acct", gateway_id: "review", secret: "CODEHAWK_CREDENTIAL_5" },
    },
    profiles: {
      primary: { connection: "direct", model: "gpt-5.6-luna", reasoning_effort: "low" },
      messages: { connection: "messages", model: "message-model" },
      generate: { connection: "generate", model: "generation-model" },
      compatible: { connection: "compatible", model: "vendor/model" },
      gateway: { connection: "gateway", provider: "openai", model: "gpt-5.6-luna" },
    },
    default_profile: "primary",
    roles: {},
  };
}

export function fixtureConfig(raw: FixtureConfig): InferenceConfig {
  const roles = Object.fromEntries(ROLES.map((role) => {
    const setting = raw.roles[role];
    return [role, { profile: setting?.profile ?? raw.default_profile, fallbacks: setting?.fallbacks ?? [] }];
  }));
  return { ...raw, roles };
}

export async function runtime() {
  return { ...await import("../../packages/action/src/inference-config.ts"), ...await import("../../packages/action/src/inference.ts") };
}

export const response = (body: unknown, status = 200, headers = {}) => Response.json(body, { status, headers });
export const answer = (text = "ok", input = 10, output = 5) => response({
  choices: [{ message: { content: text } }], usage: { prompt_tokens: input, completion_tokens: output },
});
export const messagesAnswer = (text = "ok") => response({
  content: [{ type: "text", text }, { type: "thinking", thinking: "not output" }],
  usage: { input_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 },
});
export const generateAnswer = (text = "ok") => response({
  candidates: [{ content: { parts: [{ text }] } }],
  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 4 },
});

export function recorder(responses: RecordedResponse[] = []) {
  const calls: RecordedCall[] = [];
  return { calls, fetch: async (url: string, init: RequestInit) => {
    const call = { url: String(url), init, headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(init.body as string) };
    calls.push(call);
    assert.ok(responses.length, "Unexpected extra provider request");
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === "function" ? await next(call) : next!;
  } };
}

export async function fixture({ raw = config(), responses = [], spend = createSpend(10), ...options }: { raw?: FixtureConfig; responses?: RecordedResponse[]; spend?: import("../../packages/action/src/gateway.ts").Spend } & Omit<InferenceOptions, "config"> = {}) {
  const api = await runtime();
  const record = recorder(responses);
  const client = api.createInference({ config: fixtureConfig(raw), env: { ...env }, metadata, spend, fetch: record.fetch,
    sleep: async () => {}, retries: 0, ...options });
  return { ...api, ...record, client, spend };
}
