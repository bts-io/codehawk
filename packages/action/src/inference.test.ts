import { test } from "vitest";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { createSpend, SpendCapError } from "./gateway.ts";
import { CEILING, costUsd } from "./prices.ts";
import { config, fixtureConfig, fixture, answer, messagesAnswer, generateAnswer, response, env, runtime, metadata, ROLES } from "../../../test/fixtures/inference.ts";

test("direct OpenAI works without Cloudflare and preserves request shape, usage and attribution", async () => {
  const { client, calls, spend } = await fixture({ responses: [answer("hello", 100, 50)] });
  const out = await client.complete({ role: "pr_review", system: "system", prompt: "hello", maxTokens: 600, json: true });
  assert.equal(calls[0]!.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(calls[0]!.headers.authorization, `Bearer ${env.CODEHAWK_CREDENTIAL_1}`);
  assert.deepEqual(calls[0]!.body, { model: "gpt-5.6-luna", messages: [{ role: "system", content: "system" }, { role: "user", content: "hello" }],
    max_completion_tokens: 600, store: false, reasoning_effort: "low", response_format: { type: "json_object" } });
  assert.equal(calls[0]!.init.redirect, "error");
  assert.ok(calls[0]!.init.signal instanceof AbortSignal);
  assert.ok(Object.keys(calls[0]!.headers).every((name) => !name.startsWith("cf-aig-")));
  assert.equal(out!.text, "hello");
  assert.equal(out!.profile, "primary"); assert.equal(out!.connection, "direct"); assert.equal(out!.provider, "openai");
  assert.deepEqual(out!.usage, { input: 100, output: 50 });
  assert.equal(out!.usd, costUsd(out!.model, 100, 50));
  assert.equal(spend.spent(), out!.usd);
  assert.equal(spend.calls[0]!.profile, "primary"); assert.equal(spend.calls[0]!.role, "pr_review");
});

test("direct Anthropic has its own auth, wire body and cached input accounting", async () => {
  const raw = config(); raw.roles.pr_review = { profile: "messages" };
  const { client, calls } = await fixture({ raw, responses: [messagesAnswer("first")] });
  const out = await client.complete({ role: "pr_review", system: "instructions", messages: [{ role: "user", content: "question" }], maxTokens: 80 });
  assert.equal(calls[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0]!.headers["x-api-key"], env.CODEHAWK_CREDENTIAL_2);
  assert.equal(calls[0]!.headers["anthropic-version"], "2023-06-01");
  assert.equal(calls[0]!.headers.authorization, undefined);
  assert.deepEqual(calls[0]!.body, { model: "message-model", max_tokens: 80, system: "instructions", messages: [{ role: "user", content: "question" }] });
  assert.equal(out!.text, "first"); assert.deepEqual(out!.usage, { input: 15, output: 4 });
});

test("direct Google keeps keys out of URLs and counts thought tokens", async () => {
  const raw = config(); raw.roles.pr_reply = { profile: "generate" }; raw.profiles.generate!.model = "vendor/model";
  const { client, calls } = await fixture({ raw, responses: [generateAnswer("generated")] });
  const out = await client.complete({ role: "pr_reply", system: "rules", messages: [{ role: "assistant", content: "old" }, { role: "user", content: "new" }], maxTokens: 90, json: true });
  assert.equal(calls[0]!.url, "https://generativelanguage.googleapis.com/v1beta/models/vendor%2Fmodel:generateContent");
  assert.equal(calls[0]!.headers["x-goog-api-key"], env.CODEHAWK_CREDENTIAL_3);
  assert.deepEqual(calls[0]!.body, { systemInstruction: { parts: [{ text: "rules" }] }, contents: [
    { role: "model", parts: [{ text: "old" }] }, { role: "user", parts: [{ text: "new" }] }], generationConfig: { maxOutputTokens: 90, responseMimeType: "application/json" } });
  assert.equal(new URL(calls[0]!.url).search, ""); assert.equal(out!.text, "generated");
  assert.deepEqual(out!.usage, { input: 7, output: 7 });
});

test("generic OpenAI-compatible connector accepts arbitrary model names and preserves its base path", async () => {
  const raw = config(); raw.roles.flows_driver = { profile: "compatible" };
  const { client, calls } = await fixture({ raw, responses: [answer()] });
  const out = await client.complete({ role: "flows_driver", system: "compatible rules", prompt: "p", maxTokens: 2 });
  assert.equal(calls[0]!.url, "https://models.example.com/v1/chat/completions");
  assert.equal(calls[0]!.body.model, "vendor/model");
  assert.equal(calls[0]!.headers.authorization, `Bearer ${env.CODEHAWK_CREDENTIAL_4}`);
  assert.deepEqual(calls[0]!.body.messages![0], { role: "system", content: "compatible rules" });
  assert.equal(out!.usd, (10 * CEILING.input + 5 * CEILING.output) / 1e6);
});

for (const provider of ["openai", "anthropic", "google"]) test(`Cloudflare ${provider} keeps existing routing, metadata and payload logging off`, async () => {
  const raw = config(); raw.roles.pr_review = { profile: "gateway" }; raw.profiles.gateway!.provider = provider;
  const expected: Record<string, string> = { openai: "openai/chat/completions", anthropic: "anthropic/v1/messages", google: "google-ai-studio/v1beta/models/gpt-5.6-luna:generateContent" };
  const { client, calls } = await fixture({ raw, responses: [({ openai: answer, anthropic: messagesAnswer, google: generateAnswer } as Record<string, () => Response>)[provider]!()] });
  await client.complete({ role: "pr_review", system: "gateway rules", prompt: "p" });
  assert.equal(calls[0]!.url, `https://gateway.ai.cloudflare.com/v1/acct/review/${expected[provider]}`);
  assert.equal(calls[0]!.headers["cf-aig-authorization"], `Bearer ${env.CODEHAWK_CREDENTIAL_5}`);
  assert.equal(calls[0]!.headers["cf-aig-metadata"], JSON.stringify(metadata));
  assert.equal(calls[0]!.headers["cf-aig-collect-log-payload"], "false");
  if (provider === "anthropic") {
    assert.equal(calls[0]!.body.system, "gateway rules");
    assert.equal(calls[0]!.headers["anthropic-version"], "2023-06-01");
    assert.deepEqual(calls[0]!.body.messages, [{ role: "user", content: "p" }]);
  } else if (provider === "google") {
    assert.deepEqual(calls[0]!.body.systemInstruction, { parts: [{ text: "gateway rules" }] });
  } else {
    assert.deepEqual(calls[0]!.body.messages![0], { role: "system", content: "gateway rules" });
  }
  for (const h of ["authorization", "x-api-key", "x-goog-api-key"]) assert.equal(calls[0]!.headers[h], undefined);
});

test("one installation routes every role independently and never leaks a different slot", async () => {
  const raw = config();
  const names = ["primary", "messages", "generate", "compatible", "gateway"];
  ROLES.forEach((role, i) => raw.roles[role] = { profile: names[i % names.length]! });
  const responses = ROLES.map((_, i) => [answer, messagesAnswer, generateAnswer, answer, answer][i % 5]!());
  const { client, calls } = await fixture({ raw, responses });
  for (const [i, role] of ROLES.entries()) {
    const out = await client.complete({ role, prompt: "p" });
    assert.equal(out!.profile, names[i % 5]);
    const wire = JSON.stringify({ url: calls[i]!.url, headers: calls[i]!.headers, body: calls[i]!.body });
    for (const [n, value] of Object.values(env).entries()) if (n !== i % 5) assert.ok(!wire.includes(value));
  }
});

test("fallbacks exhaust each profile's retries in declared order and attribute the successful profile", async () => {
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["messages", "generate"] };
  const { client, calls, spend } = await fixture({ raw, retries: 1, responses: [response({}, 503), response({}, 503), response({}, 429), response({}, 500), generateAnswer("last")] });
  const out = await client.complete({ role: "pr_review", prompt: "original" });
  assert.deepEqual(calls.map((c) => new URL(c.url).hostname), ["api.openai.com", "api.openai.com", "api.anthropic.com", "api.anthropic.com", "generativelanguage.googleapis.com"]);
  assert.equal(out!.profile, "generate"); assert.equal(out!.text, "last");
  assert.equal(spend.calls.length, 1);
});

for (const status of [302, 400, 401, 403, 404, 422]) test(`status ${status} stops without retry or fallback and never reflects the body`, async () => {
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["messages"] };
  const { client, calls, spend } = await fixture({ raw, retries: 3, responses: [response({ error: env.CODEHAWK_CREDENTIAL_1 }, status)] });
  await assert.rejects(client.complete({ role: "pr_review", prompt: "p" }), (e) => (e as import("./gateway.ts").GatewayError).status === status && !inspect(e, { depth: 5 }).includes(env.CODEHAWK_CREDENTIAL_1!));
  assert.equal(calls.length, 1); assert.equal(spend.spent(), 0);
});

test("network failures are charged before fallback and raw exception messages stay private", async () => {
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["messages"] };
  const { client, spend } = await fixture({ raw, responses: [new Error(env.CODEHAWK_CREDENTIAL_1), messagesAnswer()] });
  const out = await client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 });
  assert.equal(out!.profile, "messages");
  assert.equal(spend.calls[0]!.usd, costUsd("gpt-5.6-luna", 1, 100)); assert.equal(spend.calls[0]!.estimated, true);
  assert.equal(spend.calls[1]!.profile, "messages");
  const failed = await fixture({ responses: [new Error(env.CODEHAWK_CREDENTIAL_1)] });
  await assert.rejects(failed.client.complete({ role: "pr_review", prompt: "p" }), (e) => !inspect(e, { depth: 5 }).includes(env.CODEHAWK_CREDENTIAL_1!));
});

test("an exhausted fallback chain yields a typed safe error", async () => {
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["messages"] };
  const f = await fixture({ raw, responses: [response({}, 503), response({}, 503)] });
  await assert.rejects(f.client.complete({ role: "pr_review", prompt: "p" }), (e) => e instanceof f.InferenceError && /pr_review/.test(e.message));
  assert.equal(f.calls.length, 2);
});

test("spend cap stops fallback after an uncertain primary and releases that hold", async () => {
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["messages"] };
  const ceiling = costUsd("gpt-5.6-luna", 1, 100);
  const spend = createSpend(ceiling);
  const { client, calls } = await fixture({ raw, spend, responses: [new TypeError("disconnect")] });
  await assert.rejects(client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 }), SpendCapError);
  assert.equal(calls.length, 1); assert.equal(spend.spent(), ceiling);
  assert.doesNotThrow(() => spend.settle(spend.reserve("probe", 0), null));
});

test("a pending fallback holds its ceiling against another concurrent role", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((r) => release = r);
  let started: (() => void) | undefined;
  const pending = new Promise<void>((r) => started = r);
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["gateway"] };
  const worst = costUsd("gpt-5.6-luna", 1, 100);
  const f = await fixture({ raw, spend: createSpend(worst * 1.5), responses: [response({}, 503), async () => { started!(); await gate; return answer("ok", 1, 1); }] });
  const first = f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 });
  let timer;
  try {
    await Promise.race([pending, new Promise((_, reject) => timer = setTimeout(() => reject(new Error("Fallback did not start")), 1000))]);
    await assert.rejects(f.client.complete({ role: "pr_reply", prompt: "abc", maxTokens: 100 }), SpendCapError);
  } finally { clearTimeout(timer); release!(); }
  await first; assert.equal(f.calls.length, 2);
});

test("unknown models and a known name at a generic endpoint use conservative ceiling pricing", async () => {
  for (const connection of ["direct", "compatible"]) {
    const raw = config(); raw.profiles.primary = { connection, model: connection === "direct" ? "unknown-model" : "gpt-5.6-luna" };
    const f = await fixture({ raw, responses: [answer("ok", 100, 50)] });
    const out = await f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 50 });
    assert.equal(out!.usd, (100 * CEILING.input + 50 * CEILING.output) / 1e6);
  }
});

test("trusted profile prices govern both reservation and actual spend", async () => {
  const raw = config(); raw.profiles.primary!.price = { input: 2, output: 8 };
  const f = await fixture({ raw, spend: createSpend(0.0001), responses: [] });
  await assert.rejects(f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 }), SpendCapError);
  assert.equal(f.calls.length, 0);
  const ok = await fixture({ raw, responses: [answer("ok", 100, 50)] });
  assert.equal((await ok.client.complete({ role: "pr_review", prompt: "p" }))!.usd, 0.0006);
});

for (const usage of [undefined, {}, { prompt_tokens: 10 }, { completion_tokens: 2 }, { prompt_tokens: -1, completion_tokens: 2 }, { prompt_tokens: "10", completion_tokens: 2 }, { prompt_tokens: 10, completion_tokens: null }]) test(`invalid usage ${JSON.stringify(usage)} charges ceiling instead of zero`, async () => {
  const f = await fixture({ responses: [response({ choices: [{ message: { content: "ok" } }], usage })] });
  const out = await f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 });
  assert.equal(out!.estimated, true); assert.deepEqual(out!.usage, { input: 0, output: 0 });
  assert.equal(f.spend.spent(), costUsd("gpt-5.6-luna", 1, 100));
});

test("OpenAI-shaped required counters must both be finite nonnegative numbers, including valid zero usage", async () => {
  for (const connection of ["direct", "compatible"]) {
    const raw = config(); raw.profiles.primary = { connection, model: "gpt-5.6-luna" };
    for (const key of ["prompt_tokens", "completion_tokens"]) for (const invalid of [-1, "2", null, true, NaN, Infinity]) {
      const f = await fixture({ raw, responses: [{ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 4, [key]: invalid } }) }!] });
      const out = await f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 });
      assert.equal(out!.estimated, true); assert.deepEqual(out!.usage, { input: 0, output: 0 });
      const price = connection === "compatible" ? CEILING : undefined;
      const ceiling = price ? (price.input + 100 * price.output) / 1e6 : costUsd(out!.model, 1, 100);
      assert.equal(out!.usd, ceiling); assert.equal(f.spend.spent(), ceiling); assert.equal(f.calls.length, 1);
    }
    const valid = await fixture({ raw, responses: [answer("ok", 0, 0)] });
    const out = await valid.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 });
    assert.equal(out!.estimated, false); assert.deepEqual(out!.usage, { input: 0, output: 0 }); assert.equal(out!.usd, 0);
  }
});

const usageProtocols = {
  anthropic: {
    profile: "messages", input: "input_tokens", output: "output_tokens",
    optional: ["cache_creation_input_tokens", "cache_read_input_tokens"],
    body: (usage: unknown) => ({ content: [{ type: "text", text: "ok" }], usage }),
  },
  google: {
    profile: "generate", input: "promptTokenCount", output: "candidatesTokenCount",
    optional: ["thoughtsTokenCount"],
    body: (usageMetadata: unknown) => ({ candidates: [{ content: { parts: [{ text: "ok" }] } }], usageMetadata }),
  },
};

for (const [provider, wire] of Object.entries(usageProtocols)) for (const via of ["direct", "cloudflare"]) {
  const rawFor = () => {
    const raw = config();
    raw.roles.pr_review = { profile: via === "direct" ? wire.profile : "gateway" };
    if (via === "cloudflare") raw.profiles.gateway!.provider = provider;
    return raw;
  };
  test(`${via} ${provider} accepts absent optional counters and valid zero base counters`, async () => {
    const cases = [
      { usage: { [wire.input]: 10, [wire.output]: 4 }, input: 10, output: 4 },
      { usage: { [wire.input]: 0, [wire.output]: 0 }, input: 0, output: 0 },
      ...wire.optional.map((key) => ({ usage: { [wire.input]: 10, [wire.output]: 4, [key]: 3 },
        input: provider === "anthropic" ? 13 : 10, output: provider === "google" ? 7 : 4 })),
    ];
    for (const { usage, input, output } of cases) {
      const f = await fixture({ raw: rawFor(), responses: [response(wire.body(usage))] });
      const out = await f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 });
      assert.equal(out!.estimated, false); assert.deepEqual(out!.usage, { input, output });
      assert.equal(out!.usd, costUsd(out!.model, input, output));
      assert.equal(f.spend.calls[0]!.estimated, false); assert.equal(f.calls.length, 1);
    }
  });
  for (const absent of [wire.input, wire.output]) test(`${via} ${provider} missing required ${absent} charges the reservation`, async () => {
    const usage = { [wire.input]: 10, [wire.output]: 4, ...Object.fromEntries(wire.optional.map((key) => [key, 3])) };
    delete usage[absent];
    const f = await fixture({ raw: rawFor(), responses: [response(wire.body(usage))] });
    const out = await f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 });
    assert.equal(out!.text, "ok"); assert.equal(out!.estimated, true);
    assert.deepEqual(out!.usage, { input: 0, output: 0 });
    assert.equal(out!.usd, costUsd(out!.model, 1, 100));
    assert.equal(f.spend.spent(), out!.usd); assert.equal(f.spend.calls.length, 1); assert.equal(f.calls.length, 1);
  });
  for (const key of [wire.input, wire.output, ...wire.optional]) test(`${via} ${provider} invalid ${key} invalidates all usage`, async () => {
    // Custom json() keeps nonfinite JS numbers intact, instead of JSON converting them to null.
    for (const invalid of [-1, "2", null, true, NaN, Infinity, -Infinity]) {
      const data = wire.body({ [wire.input]: 10, [wire.output]: 4, [key]: invalid });
      const f = await fixture({ raw: rawFor(), responses: [{ ok: true, status: 200, json: async () => data }] });
      const out = await f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 });
      assert.equal(out!.estimated, true); assert.deepEqual(out!.usage, { input: 0, output: 0 });
      assert.equal(out!.usd, costUsd(out!.model, 1, 100));
      assert.deepEqual([f.spend.calls[0]!.input, f.spend.calls[0]!.output, f.spend.calls[0]!.estimated], [0, 0, true]);
      assert.equal(f.spend.spent(), out!.usd); assert.equal(f.calls.length, 1);
    }
  });
}

for (const [profile, provider] of [["primary"], ["messages"], ["generate"], ["compatible"], ["gateway", "openai"], ["gateway", "anthropic"], ["gateway", "google"]] as const) test(`${profile} ${provider ?? "direct"} refuses system messages before fetch for both completion methods`, async () => {
  const raw = config(); raw.roles.pr_review = { profile: profile! };
  if (provider) raw.profiles.gateway!.provider = provider;
  const f = await fixture({ raw });
  for (const method of ["complete", "completeJson"]) {
    await assert.rejects(f.client[method as "complete" | "completeJson"]({ role: "pr_review", system: "separate rules", messages: [
      { role: "system", content: "not a conversation turn" }, { role: "user", content: "question" },
    ] }), f.InferenceConfigError);
  }
  assert.equal(f.calls.length, 0); assert.equal(f.spend.spent(), 0); assert.equal(f.spend.calls.length, 0);
});

test("an unreadable success is charged before fallback", async () => {
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["messages"] };
  const f = await fixture({ raw, responses: [new Response("not-json"), messagesAnswer()] });
  assert.equal((await f.client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 }))!.profile, "messages");
  assert.equal(f.spend.calls[0]!.estimated, true); assert.equal(f.spend.calls.length, 2);
});

test("JSON repair stays on one profile, then fallback starts from original messages", async () => {
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["generate"] };
  const f = await fixture({ raw, responses: [answer('{"n":1}'), answer("invalid-json"), generateAnswer('{"n":2}')] });
  const out = await f.client.completeJson({ role: "pr_review", prompt: "original", validate: (v: { n: number; }) => v.n === 2 ? [] : ["n must be 2"] });
  assert.deepEqual(out!.value, { n: 2 }); assert.equal(out!.profile, "generate");
  assert.equal(f.calls[0]!.body.messages!.length, 1); assert.equal(f.calls[1]!.body.messages!.length, 3);
  assert.match(f.calls[1]!.body.messages!.at(-1)!.content, /n must be 2/);
  assert.ok(f.calls.slice(0, 2).every((c) => c.body.reasoning_effort === "low"));
  assert.deepEqual(f.calls[2]!.body.contents, [{ role: "user", parts: [{ text: "original" }] }]);
  assert.equal(f.spend.calls.length, 3);
});

test("a successful repair returns repaired true and never takes a third semantic attempt", async () => {
  const f = await fixture({ responses: [answer("bad"), answer('{"ok":true}')] });
  const out = await f.client.completeJson({ role: "pr_review", prompt: "p" });
  assert.equal(out!.repaired, true); assert.deepEqual(out!.value, { ok: true }); assert.equal(f.calls.length, 2);
  const twice = await fixture({ responses: [answer("bad"), answer("still bad")] });
  await assert.rejects(twice.client.completeJson({ role: "pr_review", prompt: "p" }), twice.InferenceError);
  assert.equal(twice.calls.length, 2);
});

test("retry-after and exponential backoff retain current bounded behavior", async () => {
  const waits: number[] = [];
  const f = await fixture({ retries: 3, sleep: async (ms) => waits.push(ms), responses: [response({}, 429, { "retry-after": "90" }), response({}, 503), response({}, 503), answer()] });
  await f.client.complete({ role: "pr_review", prompt: "p" });
  assert.deepEqual(waits, [30000, 2000, 4000]); assert.equal(f.calls.length, 4);
});

test("timeout aborts a hung request and charges it without waiting on a wall-clock retry", async () => {
  const f = await fixture({ timeoutMs: 10, responses: [] });
  const api = await runtime();
  // AbortSignal.timeout does not itself keep Node alive. A bounded watchdog makes the test deterministic.
  const watchdog = setTimeout(() => {}, 1000);
  try {
    const client = api.createInference({ config: fixtureConfig(config()), env, metadata, spend: f.spend, timeoutMs: 10, retries: 0,
      fetch: async (_url, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })) });
    await assert.rejects(client.complete({ role: "pr_review", prompt: "abc", maxTokens: 100 }), /10|timeout|timed out|within/i);
    assert.equal(f.spend.calls[0]!.estimated, true);
  } finally { clearTimeout(watchdog); }
});

test("missing mapped credentials stop before any request, conventional aliases never substitute", async () => {
  const api = await runtime(); let calls = 0;
  const client = api.createInference({ config: fixtureConfig(config()), env: { OPENAI_API_KEY: "fixture-not-a-slot" }, metadata, spend: createSpend(1), fetch: async () => { calls++; return answer(); } });
  await assert.rejects(client.complete({ role: "pr_review", prompt: "p" }), api.InferenceConfigError);
  assert.equal(calls, 0);
});

test("only credentials for the selected role chain are required, including fallback slots before first request", async () => {
  const direct = await fixture({ env: { CODEHAWK_CREDENTIAL_1: "fixture-direct" }, responses: [answer()] });
  assert.equal((await direct.client.complete({ role: "pr_review", prompt: "p" }))!.profile, "primary");
  const raw = config(); raw.roles.pr_review = { profile: "primary", fallbacks: ["messages"] };
  const incomplete = await fixture({ raw, env: { CODEHAWK_CREDENTIAL_1: "fixture-direct" } });
  await assert.rejects(incomplete.client.complete({ role: "pr_review", prompt: "p" }), incomplete.InferenceConfigError);
  assert.equal(incomplete.calls.length, 0);
});

test("credentials are captured privately and hostile conventional endpoint aliases are ignored", async () => {
  const mutable = { CODEHAWK_CREDENTIAL_1: "fixture-original", OPENAI_BASE_URL: "https://evil.example/v1" };
  const f = await fixture({ env: mutable, responses: [answer()] });
  mutable.CODEHAWK_CREDENTIAL_1 = "fixture-mutated";
  await f.client.complete({ role: "pr_review", prompt: "p" });
  assert.equal(f.calls[0]!.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(f.calls[0]!.headers.authorization, "Bearer fixture-original");
});

test("malformed slot credentials fail safely before fetching", async () => {
  for (const credential of ["", "key\r\ninjected: header", "x".repeat(8193)]) {
    const f = await fixture({ env: { CODEHAWK_CREDENTIAL_1: credential } });
    await assert.rejects(f.client.complete({ role: "pr_review", prompt: "p" }), f.InferenceConfigError);
    assert.equal(f.calls.length, 0);
  }
});

test("a provider response cannot relabel the configured model or its price", async () => {
  const f = await fixture({ responses: [response({ model: "provider-chosen-model", choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })] });
  const out = await f.client.complete({ role: "pr_review", prompt: "p" });
  assert.equal(out!.model, "gpt-5.6-luna"); assert.equal(f.spend.calls[0]!.model, "gpt-5.6-luna");
  assert.equal(out!.usd, costUsd("gpt-5.6-luna", 10, 5));
});

test("the default request timeout remains 120 seconds", async () => {
  const f = await fixture({ responses: [answer()] });
  const original = AbortSignal.timeout; const seen: number[] = [];
  AbortSignal.timeout = (ms) => { seen.push(ms); return original(5000); };
  try {
    await f.client.complete({ role: "pr_review", prompt: "p" });
    assert.deepEqual(seen, [120000]);
  } finally { AbortSignal.timeout = original; }
});

test("untrusted per-call endpoint, model and credential overrides are refused before network", async () => {
  const f = await fixture();
  for (const extra of [{ endpoint: "https://evil.example" }, { connection: "compatible" }, { credential: 2 }, { model: "other" }, { price: { input: 0.1, output: 0.2 } }, { role: "unknown" }]) {
    await assert.rejects(f.client.complete({ role: "pr_review", prompt: "p", ...extra }), f.InferenceConfigError);
  }
  assert.equal(f.calls.length, 0);
});

test("metadata remains mandatory and limited to five fields for every connector", async () => {
  const api = await runtime();
  for (const bad of [{ source: "x" }, { source: "x", job: "y", a: 1, b: 2, c: 3, d: 4 }]) {
    assert.throws(() => api.createInference({ config: fixtureConfig(config()), env, metadata: bad, spend: createSpend(1) }));
  }
});
