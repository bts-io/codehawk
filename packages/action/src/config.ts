import type { HandWritten } from "./pr-diff.ts";
import type { TestCommand } from "./fix-diff.ts";
export type Config = typeof DEFAULTS;
import { existsSync, readFileSync } from "node:fs";
import { SETTINGS_KEYS } from "@codehawk/shared";
import { CONFIG_FIELDS } from "./schemas/config.ts";

export const DEFAULT_CONFIG_PATH = ".github/codehawk.json";

export const DEFAULTS = {
  project: "this repository",
  stack: "",
  pr_review: {
    base_branches: [] as string[],
    rules: [] as string[],
    skip_paths: [] as string[],
    hand_written_below: null as HandWritten | null,
    input_tokens: 12_000,
    output_tokens: 6_000,
    areas_dir: ".claude/rules",
    rule_chars: 6000,
    context_tokens: 4000,
    context_files: 12,
    context_exclude_paths: [] as string[],
    related_repositories: [] as string[],
    reply_max_per_pr: 10,
    reply_output_tokens: 1500,
  },
  weekly: {
    about: "",
    project_rules_file: "",
    areas_dir: ".claude/rules",
    security_focus: [
      "Access control: a route, action or job that reads or writes data the caller does not own, or skips a role check.",
      "Authentication: a path that holds a session without the checks the rest of the code applies.",
      "Secrets and config: a secret logged, returned to the browser, sent to a model or read outside its one place.",
      "Injection: string-built SQL, unescaped HTML, user input in shell, file paths or storage keys, open redirects, SSRF.",
    ],
    bug_focus: [
      "Logic errors: a condition inverted, an off-by-one, a missing case in a switch, a default that hides a failure.",
      "Wrong figures: a total, percentage, rate or money amount that can come out wrong.",
      "Broken edge cases: empty input, one row, null optional fields, time zones and month ends.",
      "Races: two jobs or requests touching the same rows, a read then write without a lock, a retry that repeats a side effect.",
      "Error handling: a caught error that is swallowed, a job that reports success after a failure.",
    ],
    auto_fix_severities: [] as string[],
    context_tokens: 80_000,
    confirm_context_tokens: 40_000,
    exclude_paths: [] as string[],
    import_aliases: {} as Record<string, string>,
  },
  fix_issues: {
    label: "codehawk-fix",
    base_branch: "",
    output_tokens: 16_000,
    context_tokens: 40_000,
    max_issues: 5,
    test_commands: [] as TestCommand[],
    test_env: [] as string[],
    test_timeout_seconds: 600,
    deny_paths: [] as string[],
  },
  related_context: { allow: [] as string[] },
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** The defaults with the repository's config merged in, every key checked. An unknown key is an error, so a typo shows. */
export function resolveConfig(raw: unknown = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("The config must be a JSON object");
  const merged = structuredClone(DEFAULTS);
  for (const [key, value] of Object.entries(raw)) {
    if (key === "$schema" || key === "_comment" || (SETTINGS_KEYS as readonly string[]).includes(key)) continue;
    if (key === "pr_review" || key === "weekly" || key === "fix_issues" || key === "related_context") {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConfigError(`${key} must be an object`);
      for (const [inner, innerValue] of Object.entries(value)) {
        if (inner === "_comment") continue;
        set(merged, `${key}.${inner}`, innerValue);
      }
    } else set(merged, key, value);
  }
  if (merged.pr_review.hand_written_below) {
    try {
      new RegExp(merged.pr_review.hand_written_below.marker);
    } catch {
      throw new ConfigError("pr_review.hand_written_below.marker is not a valid regular expression");
    }
  }
  return merged;
}

function set(target: Config, path: string, value: unknown) {
  const check = CONFIG_FIELDS[path];
  if (!check) throw new ConfigError(`Unknown config key ${path}`);
  let ok;
  try {
    ok = check.schema.safeParse(value).success;
  } catch (error) {
    throw new ConfigError(`${path}: ${(error as Error).message}`);
  }
  if (!ok) throw new ConfigError(`${path} must be ${check.description}`);
  const [outer, inner] = path.split(".");
  if (inner) (target as unknown as Record<string, Record<string, unknown>>)[outer!]![inner] = value;
  else (target as unknown as Record<string, unknown>)[outer!] = value;
}

/** Reads the config file at `path`. A missing file means the defaults. */
export function loadConfig(path = DEFAULT_CONFIG_PATH, { exists = existsSync, read = (p: string) => readFileSync(p, "utf8") }: { exists?: (path: string) => boolean; read?: (path: string) => string } = {}) {
  if (!exists(path)) return resolveConfig({});
  let raw;
  try {
    raw = JSON.parse(read(path));
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  return resolveConfig(raw);
}

/** Apply the optional caller override for the weekly context budget. */
export function withVariables(config: Config, section: "weekly", env = process.env): Config["weekly"] {
  const weekly = config[section];
  const given = env.REVIEW_WEEKLY_CONTEXT_TOKENS;
  if (given === undefined || given === "") return weekly;
  const context_tokens = Number(given);
  const { schema, description } = CONFIG_FIELDS["weekly.context_tokens"]!;
  if (!schema.safeParse(context_tokens).success) throw new ConfigError(`REVIEW_WEEKLY_CONTEXT_TOKENS must be ${description}, not "${given}"`);
  return { ...weekly, context_tokens };
}
