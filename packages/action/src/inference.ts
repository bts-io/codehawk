import type { InferenceConfig } from "./inference-config.ts";
import type { CommonOptions, CompleteOptions, Message } from "./gateway.ts";
export interface InferenceOptions extends CommonOptions { config: InferenceConfig; env?: NodeJS.ProcessEnv }
interface InferenceRequest { role: string; excludeProfiles?: string[] }
import { createTransport, GatewayError } from "./gateway.ts";
import { InferenceConfigError, ROLES } from "./inference-config.ts";

export class InferenceError extends GatewayError {
  declare role: string | undefined;
  declare profile: string | undefined;
  constructor(message: string, status?: number, { role, profile, kind }: { role?: string; profile?: string; kind?: string | undefined } = {}) {
    super(message, status, kind);
    this.name = "InferenceError";
    if (role !== undefined) this.role = role;
    if (profile !== undefined) this.profile = profile;
  }
}

export class IndependentConfirmationError extends InferenceError {
  constructor(role: string) {
    super(`No independent inference profile remains for ${role}`, undefined, { role });
    this.name = "IndependentConfirmationError";
  }
}

const fail: (field: string) => never = (field) => { throw new InferenceConfigError(`Invalid inference option ${field}`); };
const own = (object: object, key: PropertyKey) => Object.hasOwn(object, key);

function checkRecord(value: unknown, keys: string[], path = "options"): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(path);
  for (const key of Reflect.ownKeys(value)) {
    if (!keys.includes(key as string)) fail(path);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor!.enumerable || !own(descriptor!, "value")) fail(path);
  }
}

function requestOptions(options: unknown, isJson: boolean): CompleteOptions {
  checkRecord(options, ["role", "excludeProfiles", "prompt", "messages", "system", "maxTokens", "json", ...(isJson ? ["validate"] : [])]);
  if (own(options, "prompt") && typeof options.prompt !== "string") fail("prompt");
  if (own(options, "messages")) {
    if (!Array.isArray(options.messages)) fail("messages");
    for (const message of options.messages) {
      checkRecord(message, ["role", "content"], "messages");
      if (!["user", "assistant"].includes(message.role as string) || typeof message.content !== "string") fail("messages");
    }
  } else if (typeof options.prompt !== "string") fail("prompt");
  if (own(options, "system") && typeof options.system !== "string") fail("system");
  if (own(options, "json") && typeof options.json !== "boolean") fail("json");
  if (own(options, "maxTokens") && (!Number.isInteger(options.maxTokens) || (options.maxTokens as number) < 1 || (options.maxTokens as number) > 1_000_000)) fail("maxTokens");
  if (own(options, "validate") && typeof options.validate !== "function") fail("validate");
  return {
    ...(own(options, "prompt") ? { prompt: options.prompt } : {}),
    ...(own(options, "messages") ? { messages: (options.messages as Message[]).map(({ role, content }) => ({ role, content })) } : {}),
    ...(own(options, "system") ? { system: options.system } : {}),
    ...(own(options, "maxTokens") ? { maxTokens: options.maxTokens } : {}),
    ...(own(options, "json") ? { json: options.json } : {}),
    ...(own(options, "validate") ? { validate: options.validate } : {}),
  } as CompleteOptions;
}

function eligible(error: GatewayError) {
  return ["transport", "timeout", "response", "json"].includes(error.kind!)
    || (error.kind === "http" && (error.status === 429 || (error.status! >= 500 && error.status! <= 599)));
}

// The returned client is constructed in a separate scope so it cannot retain the caller's environment.
export function createInference({
  config, env = process.env, metadata, spend, fetch = globalThis.fetch, sleep, timeoutMs, retries,
}: InferenceOptions) {
  const keys = Object.fromEntries(Object.entries(config.connections).map(([name, connection]) => [name, env[connection.secret]]));
  return clientFor({ config, keys, metadata, spend, fetch, sleep, timeoutMs, retries });
}

function clientFor({ config, keys, metadata, spend, fetch, sleep, timeoutMs, retries }: Omit<InferenceOptions, "env"> & { keys: Record<string, string | undefined> }) {
  // Constructing transports checks metadata and spend, but does not require any unused slot to exist.
  const transports = new Map<string, ReturnType<typeof createTransport>>();
  for (const role of ROLES) {
    for (const name of [config.roles[role]!.profile, ...config.roles[role]!.fallbacks]) {
      const key = `${role}:${name}`;
      if (transports.has(key)) continue;
      const profile = config.profiles[name]!;
      const connection = config.connections[profile.connection]!;
      transports.set(key, createTransport({
        connection, profile, credential: keys[profile.connection], metadata, spend, fetch, sleep, timeoutMs, retries,
        attribution: { role, profile: name, connection: profile.connection,
          provider: connection.type === "cloudflare" ? profile.provider : connection.type === "openai-compatible" ? "openai" : connection.type },
      }));
    }
  }

  function profilesFor(role: string, options: unknown = {}) {
    if (!ROLES.includes(role)) fail("role");
    checkRecord(options, ["excludeProfiles"]);
    const excludeProfiles = own(options, "excludeProfiles") ? options.excludeProfiles : [];
    if (!Array.isArray(excludeProfiles)) fail("excludeProfiles");
    const excludedModels = new Set();
    for (const name of excludeProfiles) {
      if (typeof name !== "string" || !own(config.profiles, name)) fail("excludeProfiles");
      excludedModels.add(config.profiles[name]!.model);
    }
    const setting = config.roles[role]!;
    const chain = [setting.profile, ...setting.fallbacks].filter((name) => !excludedModels.has(config.profiles[name]!.model));
    if (!chain.length) throw new IndependentConfirmationError(role);
    return chain;
  }

  function run(options: unknown, isJson: true): ReturnType<ReturnType<typeof createTransport>["completeJson"]>;
  function run(options: unknown, isJson: false): ReturnType<ReturnType<typeof createTransport>["complete"]>;
  function run(options: unknown, isJson: boolean): ReturnType<ReturnType<typeof createTransport>["complete"]>;
  async function run(options: unknown, isJson: boolean) {
    const request = requestOptions(options, isJson);
    const { role } = options as InferenceRequest;
    const chain = profilesFor(role, own(options as object, "excludeProfiles") ? { excludeProfiles: (options as InferenceRequest).excludeProfiles } : {});
    // Validate the entire eligible chain before any network request or reservation.
    for (const name of chain) {
      const connection = config.connections[config.profiles[name]!.connection]!;
      const credential = keys[config.profiles[name]!.connection];
      if (typeof credential !== "string" || !credential || credential.length > 8192 || /[\r\n]/.test(credential)) {
        throw new InferenceConfigError(`Invalid inference credential slot ${connection.secret}`);
      }
    }
    for (const [index, name] of chain.entries()) {
      try {
        return await transports.get(`${role}:${name}`)![isJson ? "completeJson" : "complete"](request);
      } catch (error) {
        // Spend and configuration failures stop immediately. Raw transport failures are never attached.
        if (!(error instanceof GatewayError)) throw error;
        if (eligible(error) && index + 1 < chain.length) continue;
        throw new InferenceError(`Inference ${role}/${name} failed (${error.kind}${error.status === undefined ? "" : ` ${error.status}`})`,
          error.status, { role, profile: name, kind: error.kind });
      }
    }
  }

  function forRole(role: string, options: { excludeProfiles?: string[] } = {}) {
    profilesFor(role, options);
    const excludeProfiles = [...(options.excludeProfiles ?? [])];
    const bound = ((isJson: boolean) => async (call: unknown) => {
      checkRecord(call, ["prompt", "messages", "system", "maxTokens", "json", ...(isJson ? ["validate"] : [])]);
      return run({ ...call, role, excludeProfiles }, isJson);
    }) as {
      (isJson: true): (call: unknown) => ReturnType<ReturnType<typeof createTransport>["completeJson"]>;
      (isJson: false): (call: unknown) => ReturnType<ReturnType<typeof createTransport>["complete"]>;
    };
    return { complete: bound(false), completeJson: bound(true), spend: spend! };
  }

  return { complete: (options: unknown) => run(options, false), completeJson: (options: unknown) => run(options, true), profilesFor, forRole, spend: spend! };
}
