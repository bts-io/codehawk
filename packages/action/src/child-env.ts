export const ALWAYS = ["PATH", "HOME", "CI"];

const RESERVED_PREFIXES = ["GITHUB_", "ACTIONS_", "RUNNER_", "CODEHAWK_", "FLOWS_", "INPUT_"];
const RESERVED_NAMES = new Set([
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
  "GOOGLE_API_KEY", "GEMINI_API_KEY", "AZURE_OPENAI_API_KEY",
]);

export class ChildEnvError extends Error {
  constructor(message: string|undefined) {
    super(message);
    this.name = "ChildEnvError";
  }
}

/**
 * The environment for a child process the bot starts: PATH, HOME and CI plus only the named variables that are set.
 * The App token, the gateway token and the S3 keys are never in it, and a name that would reach them is refused.
 */
export function childEnv(env: NodeJS.ProcessEnv, names: string[] = []) {
  for (const name of names) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new ChildEnvError(`"${name}" is not an environment variable name`);
    if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      throw new ChildEnvError(`"${name}" is kept for the bot and cannot be passed to a setup step`);
    }
  }
  const out: NodeJS.ProcessEnv = {};
  for (const name of [...ALWAYS, ...names]) if (env[name] !== undefined) out[name] = env[name];
  return out;
}
