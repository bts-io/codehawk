import { z } from "zod";
import { childEnv } from "../child-env.ts";

const isText = (v: unknown): v is string => typeof v === "string";
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isWhole = (min: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= min;
const isWholeRange = (min: number, max: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const isRelatedRepositories = (value: unknown) => Array.isArray(value) && value.length <= 3 && value.every((name) => isText(name) && REPOSITORY.test(name)) &&
  new Set(value.map((name) => name.toLowerCase())).size === value.length;
const isRelatedAllow = (v: unknown) => Array.isArray(v) && v.length <= 20 &&
  v.every((n) => isText(n) && /^[A-Za-z0-9-]{1,39}\/(?:[A-Za-z0-9._-]{1,100}|\*)$/.test(n)) &&
  new Set(v.map((n) => n.toLowerCase())).size === v.length;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const isTestCommands = (v: unknown) => Array.isArray(v) && v.length <= 10 && v.every((c) => c && typeof c === "object" && !Array.isArray(c)
  && Object.keys(c).sort().join() === "paths,run" && isTextList(c.paths) && c.paths.length > 0 && isTextList(c.run) && c.run.length > 0
  && c.paths.every(Boolean) && c.run.every(Boolean));


export const CONFIG_FIELDS: Record<string, { schema: z.ZodType; description: string }> = {
  project: { schema: z.string(), description: "a string" },
  stack: { schema: z.string(), description: "a string" },
  "pr_review.base_branches": { schema: z.custom(isTextList), description: "a list of strings" },
  "pr_review.rules": { schema: z.custom(isTextList), description: "a list of strings" },
  "pr_review.skip_paths": { schema: z.custom(isTextList), description: "a list of strings" },
  "pr_review.hand_written_below": { schema: z.custom((v) => v === null || (v && typeof v === "object" && isTextList((v as Record<string, unknown>).paths) && isText((v as Record<string, unknown>).marker) && Object.keys(v).length === 2)), description: 'null or {"paths": [...], "marker": "..."}' },
  "pr_review.input_tokens": { schema: z.custom(isWhole(2000)), description: "a whole number from 2000" },
  "pr_review.output_tokens": { schema: z.custom(isWhole(256)), description: "a whole number from 256" },
  "pr_review.areas_dir": { schema: z.custom((v) => isText(v) && v.length > 0 && !v.split("/").includes("..")), description: "a path inside the repository" },
  "pr_review.rule_chars": { schema: z.custom(isWhole(0)), description: "a whole number from 0" },
  "pr_review.context_tokens": { schema: z.custom(isWhole(0)), description: "a whole number from 0" },
  "pr_review.context_files": { schema: z.custom(isWholeRange(0, 50)), description: "a whole number from 0 to 50" },
  "pr_review.context_exclude_paths": { schema: z.custom(isTextList), description: "a list of strings" },
  "pr_review.related_repositories": { schema: z.custom(isRelatedRepositories), description: "up to 3 owner/repository names that must not repeat" },
  "pr_review.reply_max_per_pr": { schema: z.custom(isWhole(0)), description: "a whole number from 0" },
  "pr_review.reply_output_tokens": { schema: z.custom(isWhole(256)), description: "a whole number from 256" },
  "related_context.allow": { schema: z.custom(isRelatedAllow), description: "up to 20 distinct owner/repository or owner/* names" },
  "weekly.about": { schema: z.string(), description: "a string" },
  "weekly.project_rules_file": { schema: z.string(), description: "a string" },
  "weekly.areas_dir": { schema: z.custom((v) => isText(v) && v.length > 0 && !v.split("/").includes("..")), description: "a path inside the repository" },
  "weekly.security_focus": { schema: z.custom(isTextList), description: "a list of strings" },
  "weekly.bug_focus": { schema: z.custom(isTextList), description: "a list of strings" },
  "weekly.auto_fix_severities": { schema: z.custom((v) => Array.isArray(v) && v.every((x) => x === "blocker" || x === "small" || x === "theoretical")), description: "a list of blocker, small or theoretical" },
  "weekly.context_tokens": { schema: z.custom(isWhole(1000)), description: "a whole number from 1000" },
  "weekly.confirm_context_tokens": { schema: z.custom(isWhole(1000)), description: "a whole number from 1000" },
  "weekly.exclude_paths": { schema: z.custom(isTextList), description: "a list of globs" },
  "weekly.import_aliases": { schema: z.custom((v) => v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((t) => isText(t) && !t.split("/").includes(".."))), description: 'an object of import prefix to repository path, such as {"@/": "apps/web/src/"}' },
  "fix_issues.label": { schema: z.custom((v) => isText(v) && /^[A-Za-z0-9 :._-]{1,50}$/.test(v)), description: "1 to 50 characters of letters, digits, space and : . _ -" },
  "fix_issues.base_branch": { schema: z.custom((v) => v === "" || (isText(v) && BRANCH.test(v) && !v.includes(".."))), description: "empty or a branch name" },
  "fix_issues.output_tokens": { schema: z.custom(isWhole(1000)), description: "a whole number from 1000" },
  "fix_issues.context_tokens": { schema: z.custom(isWhole(1000)), description: "a whole number from 1000" },
  "fix_issues.max_issues": { schema: z.custom((v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 20), description: "a whole number from 1 to 20" },
  "fix_issues.test_commands": { schema: z.custom(isTestCommands), description: 'up to 10 entries of {"paths": [globs], "run": [command, ...args]}, both lists not empty' },
  "fix_issues.test_env": { schema: z.custom((v) => isTextList(v) && (childEnv({}, v), true)), description: "a list of environment variable names" },
  "fix_issues.test_timeout_seconds": { schema: z.custom((v) => Number.isInteger(v) && (v as number) >= 30 && (v as number) <= 1800), description: "a whole number from 30 to 1800" },
  "fix_issues.deny_paths": { schema: z.custom(isTextList), description: "a list of globs" },
};
