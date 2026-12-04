export interface TransportResponse { ok: boolean; status: number; headers?: Pick<Response["headers"], "get">; json?: () => Promise<unknown> }
export type TransportFetch = (url: string, init: RequestInit) => Promise<TransportResponse>;
import type { Connection, Profile } from "./inference-config.ts";

export interface SpendEntry { model: string; usd: number; estimated?: boolean | undefined; input?: number; output?: number; role?: string; profile?: string; connection?: string; provider?: string | undefined }
export interface Hold { usd: number }
export interface Spend { cap: number | null; calls: SpendEntry[]; spent(): number; reserve(model: string, usd: number): unknown; settle(hold: unknown, entry?: SpendEntry | null): void }
export interface Message { role: string; content: string }
export interface CompleteOptions { system?: string; messages?: Message[]; prompt?: string; maxTokens?: number; json?: boolean; validate?: (value: unknown) => string[] }
export type Completion = Awaited<ReturnType<ReturnType<typeof createTransport>["complete"]>>;
export type JsonCompletion = Awaited<ReturnType<ReturnType<typeof createTransport>["completeJson"]>>;
export interface GatewayClient { complete?(options: CompleteOptions): Promise<Completion>; completeJson(options: CompleteOptions): Promise<{ value: unknown; model?: string | undefined; profile?: string | undefined }>; readonly forRole?: (role: string, options?: { excludeProfiles?: string[] }) => GatewayClient; readonly profilesFor?: (role: string) => string[]; spend?: Spend | undefined }
export interface CommonOptions { metadata?: Record<string, unknown> | undefined; spend?: Spend | undefined; fetch?: TransportFetch | undefined; sleep?: ((ms: number) => unknown) | undefined; timeoutMs?: number | undefined; retries?: number | undefined }
export interface TransportOptions extends CommonOptions { connection: Connection; profile: Profile; credential?: string | undefined; attribution?: { role: string; profile: string; connection: string; provider: string | undefined } }
interface BuilderOptions { model: string; system: string; messages: Message[]; maxTokens: number; json: boolean; reasoningEffort?: string | undefined }
interface WireAnswer { choices?: { message?: { content?: unknown } }[]; content?: { type?: string; text?: unknown }[]; usage?: Record<string, number>; candidates?: { content?: { parts?: { text?: unknown }[] } }[]; usageMetadata?: Record<string, number> }
interface BuiltRequest { path: string; body: unknown; headers?: Record<string, string>; read(data: WireAnswer): { text: unknown; input: number; output: number; estimated: boolean } }
type JsonResult = { ok: true; value: unknown; problems?: never } | { ok: false; problems: string[]; value?: never };
import { CEILING, costUsd } from "./prices.ts";

export class SpendCapError extends Error {
  declare scope: string | undefined;
  constructor(message: string, scope?: string) {
    super(message);
    this.name = "SpendCapError";
    this.scope = scope;
  }
}

export class GatewayError extends Error {
  declare status: number | undefined;
  declare kind: string | undefined;
  constructor(message: string, status?: number, kind?: string) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    if (kind) this.kind = kind;
  }
}

/**
 * One spend tracker per run, shared by every call in it. A call holds its worst case (whole prompt plus the most it may
 * write) until it settles, so calls running at the same time cannot pass the cap together.
 */
export function createSpend(capUsd: number | null, { scope, allowUncapped = false }: { scope?: string; allowUncapped?: boolean } = {}) {
  const uncapped = allowUncapped && capUsd === null;
  if (!uncapped && !(typeof capUsd === "number" && Number.isFinite(capUsd) && capUsd > 0)) {
    throw new SpendCapError("The spend cap must be a positive number of USD", scope);
  }
  const calls: SpendEntry[] = [];
  const holds = new Set<Hold>();
  const spent = () => calls.reduce((sum, c) => sum + c.usd, 0);
  const held = () => [...holds].reduce((sum, h) => sum + h.usd, 0);
  return {
    cap: capUsd,
    calls,
    spent,
    reserve(model: string, usd: number) {
      if (!uncapped && spent() + held() + usd > capUsd!) {
        throw new SpendCapError(
          `A call to ${model} could cost up to $${usd.toFixed(4)}, which would pass the $${capUsd} cap ($${spent().toFixed(4)} spent)`,
          scope,
        );
      }
      const hold = { usd };
      holds.add(hold);
      return hold;
    },
    settle(hold: Hold, entry?: SpendEntry | null) {
      if (holds.delete(hold) && entry) calls.push(entry);
    },
  };
}

const CHARS_PER_TOKEN = 3;
const estimateTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

function usage(counters: Record<string, number> | undefined, input: string, output: string, extraInput: string[] = [], extraOutput: string[] = []) {
  const valid = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const optional = [...extraInput, ...extraOutput];
  if (!counters || !valid(counters[input]) || !valid(counters[output])
    || optional.some((key) => Object.hasOwn(counters, key) && !valid(counters[key]))) {
    return { input: 0, output: 0, estimated: true };
  }
  const sum = (base: string, extras: string[]) => extras.reduce((total, key) => total + (counters[key] ?? 0), counters[base]!);
  const counts = { input: sum(input, extraInput), output: sum(output, extraOutput) };
  return valid(counts.input) && valid(counts.output) ? { ...counts, estimated: false } : { input: 0, output: 0, estimated: true };
}

function openaiRequest({ model, system, messages, maxTokens, json, reasoningEffort }: BuilderOptions) {
  const all = system ? [{ role: "system", content: system }, ...messages] : messages;
  return {
    path: "openai/chat/completions",
    body: {
      model,
      messages: all,
      max_completion_tokens: maxTokens,
      store: false,
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      ...(json ? { response_format: { type: "json_object" } } : {}),
    },
    read: (data: WireAnswer) => ({
      text: data.choices?.[0]?.message?.content,
      ...usage(data.usage, "prompt_tokens", "completion_tokens"),
    }),
  };
}

function anthropicRequest({ model, system, messages, maxTokens }: BuilderOptions) {
  return {
    path: "anthropic/v1/messages",
    headers: { "anthropic-version": "2023-06-01" },
    body: { model, max_tokens: maxTokens, ...(system ? { system } : {}), messages },
    read: (data: WireAnswer) => ({
      text: textParts(data.content?.filter((b) => b.type === "text")),
      ...usage(data.usage, "input_tokens", "output_tokens", ["cache_creation_input_tokens", "cache_read_input_tokens"]),
    }),
  };
}

function googleRequest({ model, system, messages, maxTokens, json }: BuilderOptions) {
  return {
    path: `google-ai-studio/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    body: {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
      generationConfig: { maxOutputTokens: maxTokens, ...(json ? { responseMimeType: "application/json" } : {}) },
    },
    read: (data: WireAnswer) => ({
      text: textParts(data.candidates?.[0]?.content?.parts),
      ...usage(data.usageMetadata, "promptTokenCount", "candidatesTokenCount", [], ["thoughtsTokenCount"]),
    }),
  };
}

const BUILDERS: Record<string, (options: BuilderOptions) => BuiltRequest> = { openai: openaiRequest, anthropic: anthropicRequest, google: googleRequest };

function textParts(parts: unknown) {
  if (!Array.isArray(parts)) return undefined;
  if (parts.some((part) => part.text !== undefined && typeof part.text !== "string")) return undefined;
  return parts.map((part) => part.text ?? "").join("");
}

const retryable = (status: number) => status === 429 || (status >= 500 && status <= 599);

function backoffMs(attempt: number, response?: { headers?: Pick<Response["headers"], "get"> }) {
  const after = Number(response?.headers?.get?.("retry-after"));
  if (Number.isFinite(after) && after > 0) return Math.min(after * 1000, 30_000);
  return Math.min(1000 * 2 ** attempt, 30_000);
}

const METADATA_LIMIT = 5;

function checkContext(metadata: Record<string, unknown> | undefined, spend: Spend | undefined): asserts spend is Spend {
  if (!metadata?.source || !metadata?.job) throw new GatewayError("metadata needs a source and a job");
  if (Object.keys(metadata).length > METADATA_LIMIT) throw new GatewayError(`metadata takes at most ${METADATA_LIMIT} entries`);
  if (!spend) throw new GatewayError("a spend tracker is required");
}

/**
 * One fixed connection/profile pair, sharing retry, spend and JSON repair behavior across every connector.
 * Cloudflare receives at most five metadata entries and never logs request or response payloads.
 */
export function createTransport({
  connection,
  profile,
  credential,
  metadata,
  spend,
  fetch = globalThis.fetch,
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = 120_000,
  retries = 3,
  attribution,
}: TransportOptions) {
  checkContext(metadata, spend);
  const { model, reasoning_effort: reasoningEffort } = profile;
  const provider = connection.type === "cloudflare" ? profile.provider
    : connection.type === "openai-compatible" ? "openai" : connection.type;
  const price = profile.price ?? (connection.type === "openai-compatible" ? CEILING : undefined);
  const identifiers = attribution ? {
    role: attribution.role, profile: attribution.profile, connection: attribution.connection, provider: attribution.provider,
  } : {};
  const baseHeaders: Record<string, string> = { "content-type": "application/json" };
  let base: string | undefined;
  if (connection.type === "cloudflare") {
    base = `https://gateway.ai.cloudflare.com/v1/${connection.account_id}/${connection.gateway_id}`;
    Object.assign(baseHeaders, {
      "cf-aig-authorization": `Bearer ${credential}`,
      "cf-aig-collect-log-payload": "false",
      "cf-aig-metadata": JSON.stringify(metadata),
    });
  } else if (connection.type === "openai-compatible") {
    base = connection.base_url;
    baseHeaders.authorization = `Bearer ${credential}`;
  } else if (provider === "openai") {
    base = "https://api.openai.com";
    baseHeaders.authorization = `Bearer ${credential}`;
  } else if (provider === "anthropic") {
    base = "https://api.anthropic.com";
    baseHeaders["x-api-key"] = credential!;
  } else {
    base = "https://generativelanguage.googleapis.com";
    baseHeaders["x-goog-api-key"] = credential!;
  }

  async function complete({ system = "", messages, prompt, maxTokens = 2000, json = false }: CompleteOptions) {
    const turns = messages ?? [{ role: "user", content: prompt! }];
    const request = BUILDERS[provider!]!({ model, system, messages: turns, maxTokens, json, reasoningEffort });
    const path = connection.type === "cloudflare" ? request.path
      : connection.type === "openai-compatible" ? "chat/completions"
        : provider === "openai" ? "v1/chat/completions"
          : provider === "anthropic" ? "v1/messages" : request.path.slice("google-ai-studio/".length);
    const promptText = system + turns.map((m) => m.content).join("\n");
    const ceiling = costUsd(model, estimateTokens(promptText), maxTokens, price);
    let hold: unknown = spend!.reserve(model, ceiling);
    const settle = (entry: SpendEntry | null) => {
      const current = hold;
      hold = null;
      if (current) spend!.settle(current, entry);
    };
    const uncertain = () => settle({ model, input: 0, output: 0, usd: ceiling, estimated: true, ...identifiers });

    try {
      for (let attempt = 0; ; attempt++) {
        let response;
        try {
          response = await fetch(`${base}/${path}`, {
            method: "POST",
            headers: { ...baseHeaders, ...request.headers },
            body: JSON.stringify(request.body),
            signal: AbortSignal.timeout(timeoutMs),
            redirect: "error",
          });
        } catch (error) {
          // Node's native fetch rejects redirect:error before returning a Response.
          // Match only its internal sentinel, never copy its cause into a public error.
          if (error instanceof TypeError && (error.cause as Error | undefined)?.message === "unexpected redirect") {
            settle(null);
            throw new GatewayError(`${model} redirect was refused`, undefined, "http");
          }
          const timedOut = (error as Error | null)?.name === "TimeoutError" || (error as Error | null)?.name === "AbortError";
          uncertain();
          if (attempt >= retries) {
            throw new GatewayError(timedOut ? `${model} did not answer within ${timeoutMs} ms` : `${model} request failed`, undefined, timedOut ? "timeout" : "transport");
          }
          await sleep(backoffMs(attempt));
          hold = spend!.reserve(model, ceiling);
          continue;
        }
        if (!response.ok) {
          if (retryable(response.status) && attempt < retries) {
            await sleep(backoffMs(attempt, response));
            continue;
          }
          settle(null);
          throw new GatewayError(`${model} answered ${response.status}`, response.status, "http");
        }
        let read;
        try {
          read = request.read(await response.json!() as WireAnswer);
          if (typeof read.text !== "string") throw new Error("Missing text");
        } catch {
          uncertain();
          throw new GatewayError(`${model} sent an answer that could not be read`, undefined, "response");
        }
        const usd = read.estimated ? ceiling : costUsd(model, read.input, read.output, price);
        settle({ model, input: read.input, output: read.output, usd, estimated: read.estimated, ...identifiers });
        return { text: read.text, model, usage: { input: read.input, output: read.output }, usd, estimated: read.estimated, ...identifiers };
      }
    } finally { settle(null); }
  }

  /**
   * Asks for JSON and checks it with `validate(value)`, which returns a list of problems (empty when it is fine). One
   * repair call is made with the problems named, and a second failure throws.
   */
  async function completeJson({ validate = () => [], ...options }: CompleteOptions) {
    const turns = options.messages ?? [{ role: "user", content: options.prompt! }];
    const first = await complete({ ...options, messages: turns, json: true });
    const checked = checkJson(first.text, validate);
    if (checked.ok) return { ...first, value: checked.value, repaired: false };
    const repair = [
      ...turns,
      { role: "assistant", content: first.text },
      {
        role: "user",
        content: `That answer could not be used: ${checked.problems.join("; ")}. Reply again with only the corrected JSON, no prose and no code fence.`,
      },
    ];
    const second = await complete({ ...options, messages: repair, json: true });
    const again = checkJson(second.text, validate);
    if (again.ok) return { ...second, value: again.value, repaired: true };
    const detail = attribution ? "" : `: ${again.problems.join("; ")}`;
    throw new GatewayError(`${model} returned unusable JSON twice${detail}`, undefined, "json");
  }

  return { complete, completeJson, spend };
}

/** The JSON inside a model's answer: bare, in a code fence, or the outermost object or array in prose. */
export function extractJson(text: unknown): JsonResult {
  const trimmed = String(text ?? "").trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/i.exec(trimmed);
  const candidates = [trimmed, fenced?.[1]];
  const start = trimmed.search(/[[{]/);
  if (start >= 0) {
    const close = trimmed[start] === "{" ? "}" : "]";
    candidates.push(trimmed.slice(start, trimmed.lastIndexOf(close) + 1));
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {}
  }
  return { ok: false, problems: ["the answer is not valid JSON"] };
}

function checkJson(text: string, validate: (value: unknown) => string[]): JsonResult {
  const parsed = extractJson(text);
  if (!parsed.ok) return parsed;
  try {
    const problems = validate(parsed.value) ?? [];
    if (!Array.isArray(problems) || problems.some((problem) => typeof problem !== "string")) throw new Error("Invalid problem list");
    return problems.length ? { ok: false, problems } : parsed;
  } catch {
    return { ok: false, problems: ["the answer could not be validated"] };
  }
}
