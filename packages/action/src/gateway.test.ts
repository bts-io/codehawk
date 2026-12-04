import type { TransportFetch, TransportResponse, Message } from "./gateway.ts";
import { test } from "vitest";
import assert from "node:assert/strict";
import { createTransport, createSpend, extractJson, GatewayError, SpendCapError } from "./gateway.ts";
import { costUsd } from "./prices.ts";

function gatewayTransport(options: import("./gateway.ts").CommonOptions, model: string, provider = "openai", reasoning_effort?: string) {
  return createTransport({ ...options, connection: { type: "cloudflare", secret: "CODEHAWK_GATEWAY_TOKEN", account_id: "acct", gateway_id: "example" },
    profile: { model, provider, reasoning_effort }, credential: "tok" });
}
const metadata = { source: "codehawk", job: "test" };
const noSleep = async () => {};

function json(body: unknown, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const openaiAnswer = (text: string, prompt = 100, completion = 50) => ({
  choices: [{ message: { content: text } }],
  usage: { prompt_tokens: prompt, completion_tokens: completion },
});

function recorder(responses: (TransportResponse | Error | (() => TransportResponse | Promise<TransportResponse>))[]) {
  const calls: { url: string; init: RequestInit & { headers?: Record<string, string> }; body: { messages?: Message[]; system?: string; contents?: { role: string; parts: { text: string }[] }[]; generationConfig?: { responseMimeType?: string; reasoningEffort?: unknown }; [key: string]: unknown } }[] = [];
  const fetch: TransportFetch = async (url, init) => {
    calls.push({ url, init: init as RequestInit & { headers?: Record<string, string> }, body: JSON.parse(init.body as string) });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next!;
  };
  return { calls, fetch };
}

test("an OpenAI call carries the gateway auth and metadata headers, no provider key, and records its cost", async () => {
  const { calls, fetch } = recorder([json(openaiAnswer("hi", 1000, 500))]);
  const spend = createSpend(1);
  const gw = gatewayTransport({ metadata, spend, fetch, sleep: noSleep }, "gpt-5.6-luna", "openai", "low");
  const out = await gw.complete({ system: "be brief", prompt: "say hi", maxTokens: 600 });
  assert.equal(out.text, "hi");
  assert.equal(calls[0]!.url, "https://gateway.ai.cloudflare.com/v1/acct/example/openai/chat/completions");
  const headers = calls[0]!.init.headers;
  assert.equal(headers!["cf-aig-authorization"], "Bearer tok");
  assert.equal(headers!["cf-aig-metadata"], JSON.stringify(metadata));
  assert.equal(headers!["cf-aig-collect-log-payload"], "false");
  assert.equal(headers!.authorization, undefined);
  assert.deepEqual(calls[0]!.body.messages![0], { role: "system", content: "be brief" });
  assert.equal(calls[0]!.body.store, false);
  assert.equal(calls[0]!.body.reasoning_effort, "low");
  assert.equal(out.usd, costUsd("gpt-5.6-luna", 1000, 500));
  assert.equal(spend.spent(), out.usd);
});

test("Anthropic and Google calls use their own paths, bodies and usage fields", async () => {
  const { calls, fetch } = recorder([
    json({ content: [{ type: "text", text: "a" }], usage: { input_tokens: 10, output_tokens: 5 } }),
    json({ candidates: [{ content: { parts: [{ text: "g" }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 4 } }),
  ]);
  const options = { metadata, spend: createSpend(1), fetch, sleep: noSleep };
  const a = await gatewayTransport(options, "claude-haiku-4-5", "anthropic", "low").complete({ system: "s", prompt: "p" });
  const g = await gatewayTransport(options, "gemini-3.5-flash-lite", "google", "low").complete({ prompt: "p", json: true });
  assert.match(calls[0]!.url, /\/anthropic\/v1\/messages$/);
  assert.equal(calls[0]!.init.headers!["anthropic-version"], "2023-06-01");
  assert.equal(calls[0]!.body.system, "s");
  assert.deepEqual(a.usage, { input: 10, output: 5 });
  assert.match(calls[1]!.url, /\/google-ai-studio\/v1beta\/models\/gemini-3.5-flash-lite:generateContent$/);
  assert.equal(calls[1]!.body.generationConfig!.responseMimeType, "application/json");
  assert.equal(calls[0]!.body.reasoning_effort, undefined);
  assert.equal(calls[1]!.body.reasoning_effort, undefined);
  assert.equal(calls[1]!.body.generationConfig!.reasoningEffort, undefined);
  assert.deepEqual(g.usage, { input: 7, output: 7 });
});

test("the cap refuses a call whose worst case would pass it, before any request", async () => {
  const { calls, fetch } = recorder([]);
  const gw = gatewayTransport({ metadata, spend: createSpend(0.001), fetch, sleep: noSleep }, "claude-opus-5", "anthropic");
  await assert.rejects(gw.complete({ prompt: "x", maxTokens: 4000 }), SpendCapError);
  assert.equal(calls.length, 0);
});

test("uncapped tracking requires explicit permission and still accounts for settled calls", async () => {
  assert.throws(() => createSpend(null), SpendCapError);
  for (const value of [undefined, 0, -1, NaN]) {
    assert.throws(() => createSpend(value!, { allowUncapped: true }), SpendCapError);
  }
  const spend = createSpend(null, { allowUncapped: true });
  const first = spend.reserve("gpt-5.6-sol", 100);
  const second = spend.reserve("gpt-5.6-sol", 200);
  spend.settle(first, { model: "gpt-5.6-sol", usd: 2, estimated: false });
  spend.settle(second, { model: "gpt-5.6-sol", usd: 3, estimated: true });
  assert.equal(spend.cap, null);
  assert.equal(spend.spent(), 5);
  assert.equal(spend.calls.length, 2);
  const { calls, fetch } = recorder([json(openaiAnswer("ok", 12000, 6000))]);
  const gw = gatewayTransport({ metadata, spend, fetch, sleep: noSleep }, "gpt-5.6-sol");
  const out = await gw.complete({ prompt: "x", maxTokens: 6000 });
  assert.equal(calls.length, 1);
  assert.equal(spend.spent(), 5 + out.usd);
});

test("the cap counts what was spent, so a later call is refused", async () => {
  const { fetch } = recorder([json(openaiAnswer("ok", 10_000, 10_000))]);
  const spend = createSpend(0.02);
  const gw = gatewayTransport({ metadata, spend, fetch, sleep: noSleep }, "gpt-5.6-luna");
  await gw.complete({ prompt: "x", maxTokens: 10_000 });
  await assert.rejects(gw.complete({ prompt: "x", maxTokens: 10_000 }), SpendCapError);
});

test("calls in flight hold their worst case, so parallel calls cannot pass the cap together", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((r) => (release = r));
  const fetch = async () => {
    await gate;
    return json(openaiAnswer("ok", 1, 1));
  };
  const worst = costUsd("gpt-5.6-luna", 1, 1000);
  const gw = gatewayTransport({ metadata, spend: createSpend(worst * 1.5), fetch, sleep: noSleep }, "gpt-5.6-luna");
  const first = gw.complete({ prompt: "x", maxTokens: 1000 });
  await assert.rejects(gw.complete({ prompt: "x", maxTokens: 1000 }), SpendCapError);
  release!();
  await first;
});

test("429 and 5xx are retried with backoff, honouring retry-after", async () => {
  const waits: number[] = [];
  const { calls, fetch } = recorder([json({}, 429, { "retry-after": "2" }), json({}, 503), json(openaiAnswer("ok"))]);
  const gw = gatewayTransport({ metadata, spend: createSpend(1), fetch, sleep: async (ms) => waits.push(ms) }, "gpt-5.6-luna");
  const out = await gw.complete({ prompt: "x" });
  assert.equal(out.text, "ok");
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [2000, 2000]);
});

test("a 400 is not retried and gives up its hold", async () => {
  const { calls, fetch } = recorder([json({ error: "bad" }, 400)]);
  const spend = createSpend(1);
  const gw = gatewayTransport({ metadata, spend, fetch, sleep: noSleep }, "gpt-5.6-luna");
  await assert.rejects(gw.complete({ prompt: "x" }), (e) => (e as import("./gateway.ts").GatewayError).status === 400);
  assert.equal(calls.length, 1);
  assert.equal(spend.spent(), 0);
});

test("retries stop after the limit", async () => {
  const { calls, fetch } = recorder([json({}, 500), json({}, 500), json({}, 500)]);
  const gw = gatewayTransport({ metadata, spend: createSpend(1), fetch, sleep: noSleep, retries: 2 }, "gpt-5.6-luna");
  await assert.rejects(gw.complete({ prompt: "x" }), (e) => (e as import("./gateway.ts").GatewayError).status === 500);
  assert.equal(calls.length, 3);
});

test("a timeout is charged at the worst case, since the model may have answered", async () => {
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const { fetch } = recorder([timeout]);
  const spend = createSpend(1);
  const gw = gatewayTransport({ metadata, spend, fetch, sleep: noSleep, retries: 0, timeoutMs: 5 }, "gpt-5.6-luna");
  await assert.rejects(gw.complete({ prompt: "x", maxTokens: 100 }), /did not answer within 5 ms/);
  assert.equal(spend.calls[0]!.estimated, true);
  assert.ok(spend.spent() > 0);
});

test("a real timeout aborts a hung request", async () => {
  const fetch: TransportFetch = (url, init) =>
    new Promise<TransportResponse>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
  const gw = gatewayTransport({ metadata, spend: createSpend(1), fetch, sleep: noSleep, retries: 0, timeoutMs: 20 }, "gpt-5.6-luna");
  await assert.rejects(gw.complete({ prompt: "x" }), /did not answer/);
});

test("completeJson asks for JSON and returns the parsed value", async () => {
  const { calls, fetch } = recorder([json(openaiAnswer('{"findings":[]}'))]);
  const gw = gatewayTransport({ metadata, spend: createSpend(1), fetch, sleep: noSleep }, "gpt-5.6-luna");
  const out = await gw.completeJson({ prompt: "json please" });
  assert.deepEqual(out.value, { findings: [] });
  assert.equal(out.repaired, false);
  assert.deepEqual(calls[0]!.body.response_format, { type: "json_object" });
});

test("completeJson makes one repair call naming the problems, then gives up", async () => {
  const { calls, fetch } = recorder([json(openaiAnswer("nope")), json(openaiAnswer('{"n":2}'))]);
  const gw = gatewayTransport({ metadata, spend: createSpend(1), fetch, sleep: noSleep }, "gpt-5.6-luna", "openai", "low");
  const validate = (v: unknown) => ((v as Record<string, unknown>).n === 2 ? [] : ["n must be 2"]);
  const out = await gw.completeJson({ prompt: "p", validate });
  assert.equal(out.repaired, true);
  assert.ok(calls.every((call) => call.body.reasoning_effort === "low"));
  assert.deepEqual(out.value, { n: 2 });
  const repairTurns = calls[1]!.body.messages;
  assert.equal(repairTurns!.at(-2)!.content, "nope");
  assert.match(repairTurns!.at(-1)!.content, /not valid JSON/);

  const twice = recorder([json(openaiAnswer('{"n":1}')), json(openaiAnswer('{"n":1}'))]);
  const gw2 = gatewayTransport({ metadata, spend: createSpend(1), fetch: twice.fetch, sleep: noSleep }, "gpt-5.6-luna");
  await assert.rejects(gw2.completeJson({ prompt: "p", validate }), /unusable JSON twice: n must be 2/);
  assert.match(twice.calls[1]!.body.messages!.at(-1)!.content, /n must be 2/);
});

test("extractJson reads bare, fenced and embedded JSON", () => {
  assert.deepEqual(extractJson('{"a":1}').value, { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```').value, { a: 1 });
  assert.deepEqual(extractJson('Here it is: [1,2] done').value, [1, 2]);
  assert.equal(extractJson("no json").ok, false);
});

test("createGateway refuses missing metadata and more than five metadata entries", () => {
  assert.throws(() => gatewayTransport({ metadata: { source: "x" }, spend: createSpend(1) }, "gpt-5.6-luna"), GatewayError);
  const six = { source: "a", job: "b", c: 1, d: 2, e: 3, f: 4 };
  assert.throws(() => gatewayTransport({ metadata: six, spend: createSpend(1) }, "gpt-5.6-luna"), /at most 5/);
});


test("a network disconnect is charged at its ceiling before retrying", async () => {
  const { calls, fetch } = recorder([new TypeError("connection reset after send"), json(openaiAnswer("ok", 1, 1))]);
  const spend = createSpend(1);
  const gw = gatewayTransport({ metadata, spend, fetch, sleep: noSleep, retries: 1 }, "gpt-5.6-sol");
  await gw.complete({ prompt: "abc", maxTokens: 8000 });
  assert.equal(calls.length, 2);
  assert.equal(spend.calls[0]!.usd, costUsd("gpt-5.6-sol", 1, 8000));
  assert.equal(spend.calls[0]!.estimated, true);
  assert.equal(spend.calls[1]!.estimated, false);
});

test("a network failure cannot retry when another reservation would exceed the cap", async () => {
  const { calls, fetch } = recorder([new TypeError("connection reset")]);
  const ceiling = costUsd("gpt-5.6-sol", 1, 8000);
  const spend = createSpend(ceiling);
  const gw = gatewayTransport({ metadata, spend, fetch, sleep: noSleep, retries: 1 }, "gpt-5.6-sol");
  await assert.rejects(gw.complete({ prompt: "abc", maxTokens: 8000 }), SpendCapError);
  assert.equal(calls.length, 1);
  assert.equal(spend.spent(), ceiling);
});
