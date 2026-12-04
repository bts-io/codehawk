import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, loadConfig, resolveConfig, withVariables } from "./config.ts";
import { capFor, parseSettings } from "./settings.ts";
import { systemPrompt } from "./pr-review-prompt.ts";
import { weeklySettings } from "./weekly.ts";
import { findSystem, confirmSystem } from "./weekly-prompts.ts";

test("defaults hold the PR chunk budget and caps", () => {
  assert.equal(DEFAULTS.pr_review.input_tokens, 12_000);
  assert.equal(DEFAULTS.pr_review.output_tokens, 6_000);
  assert.equal(DEFAULTS.pr_review.context_tokens, 4000);
  assert.equal(DEFAULTS.pr_review.context_files, 12);
  assert.deepEqual(DEFAULTS.pr_review.context_exclude_paths, []);
  assert.deepEqual(DEFAULTS.pr_review.related_repositories, []);
});

test("the config overrides defaults per key and leaves the rest", () => {
  const config = resolveConfig({ project: "Shop", pr_review: { rules: ["Rule one"] }, weekly: { areas_dir: "docs/areas" } });
  assert.equal(config.project, "Shop");
  assert.deepEqual(config.pr_review.rules, ["Rule one"]);
  assert.equal(config.pr_review.input_tokens, 12_000);
  assert.equal(config.weekly.areas_dir, "docs/areas");
});

test("unknown keys, wrong types and bad markers are refused by name", () => {
  assert.throws(() => resolveConfig({ pr_reveiw: {} }), /Unknown config key pr_reveiw/);
  assert.throws(() => resolveConfig({ pr_review: { modle: "x" } }), /Unknown config key pr_review\.modle/);
  assert.throws(() => resolveConfig({ pr_review: { input_tokens: 100 } }), /whole number from 2000/);
  assert.throws(() => resolveConfig({ pr_review: { rules: "one" } }), /list of strings/);
  assert.throws(() => resolveConfig({ pr_review: { context_tokens: -1 } }), /whole number from 0/);
  assert.throws(() => resolveConfig({ pr_review: { context_files: 51 } }), /whole number from 0 to 50/);
  assert.throws(() => resolveConfig({ pr_review: { context_exclude_paths: "private/**" } }), /list of strings/);
  assert.throws(() => resolveConfig({ pr_review: { related_repositories: ["missing-owner"] } }), /owner\/repository/);
  assert.throws(() => resolveConfig({ pr_review: { related_repositories: ["a/b", "c/d", "e/f", "g/h"] } }), /up to 3/);
  assert.throws(() => resolveConfig({ pr_review: { related_repositories: ["a/b", "A/B"] } }), /must not repeat/);
  assert.throws(() => resolveConfig({ weekly: { areas_dir: "../x" } }), /inside the repository/);
  assert.throws(() => resolveConfig({ pr_review: { hand_written_below: { paths: ["a"], marker: "(" } } }), /valid regular expression/);
  assert.throws(() => resolveConfig([]), /JSON object/);
  assert.throws(() => resolveConfig({ weekly: { import_aliases: { "@/": "../x" } } }), /import prefix to repository path/);
  assert.equal(resolveConfig({ weekly: { import_aliases: { "@/": "src/" } } }).weekly.import_aliases["@/"], "src/");
  assert.equal(DEFAULTS.weekly.confirm_context_tokens, 40_000);
});

test("repository variables override the config, and empty variables are ignored", () => {
  const config = resolveConfig({ weekly: { context_tokens: 2000 } });
  assert.equal(withVariables(config, "weekly", { REVIEW_WEEKLY_CONTEXT_TOKENS: "3000" }).context_tokens, 3000);
  assert.equal(withVariables(config, "weekly", { REVIEW_WEEKLY_CONTEXT_TOKENS: "" }).context_tokens, 2000);
  assert.throws(() => withVariables(config, "weekly", { REVIEW_WEEKLY_CONTEXT_TOKENS: "12.5" }), /whole number from 1000/);
});

test("a missing config file means the defaults, a broken one fails with its path", () => {
  const dir = mkdtempSync(join(tmpdir(), "codehawk-config-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(loadConfig(join(dir, "none.json")), resolveConfig({}));
  const broken = join(dir, "codehawk.json");
  writeFileSync(broken, "{ nope");
  assert.throws(() => loadConfig(broken), /codehawk\.json is not valid JSON/);
  writeFileSync(broken, JSON.stringify({ project: "Shop" }));
  assert.equal(loadConfig(broken).project, "Shop");
});

test("the repository's rules reach the PR prompt, and no rules section appears without them", () => {
  const prompt = systemPrompt({ project: "Shop", stack: "Go, Postgres", rules: ["Orders keep a tenant id."] });
  assert.match(prompt, /^Review regressions in the diff of Shop: Go, Postgres\./);
  assert.match(prompt, /repository rules only with a concrete runtime failure:\n- Orders keep a tenant id\./);
  assert.doesNotMatch(systemPrompt(), /repository rules/);
});

test("the weekly prompts take the project, its description, its rules file and the focus lists from the config", () => {
  const config = resolveConfig({ project: "Shop", weekly: { about: "Shop is not live.", project_rules_file: "RULES.md",
    security_focus: ["Tenancy holes."], bug_focus: ["Wrong totals."] } });
  const settings = weeklySettings({}, config);
  assert.equal(settings.projectRulesFile, "RULES.md");
  const focus = { securityFocus: settings.securityFocus, bugFocus: settings.bugFocus };
  const security = findSystem("security", { project: settings.project, about: settings.about, projectRulesFile: settings.projectRulesFile, ...focus });
  assert.match(security, /^You review one area of Shop for security faults\.\n\nShop is not live\./);
  assert.match(security, /the project's RULES\.md/);
  assert.match(security, /## What to look for\n\n- Tenancy holes\.\n\n## How to report/);
  assert.match(security, /"kind":"security"/);
  assert.match(security, /Ten findings at most/);
  const bug = findSystem("bug", { project: "Shop", ...focus });
  assert.match(bug, /^You hunt for bugs in one area of Shop\./);
  assert.match(bug, /- Wrong totals\./);
  assert.doesNotMatch(bug, /Tenancy holes|project's RULES/);
  const both = findSystem("both", { project: "Shop", ...focus });
  assert.match(both, /^You review one area of Shop for security faults and bugs\./);
  assert.match(both, /## Security faults to look for\n\n- Tenancy holes\.\n\n## Bugs to look for\n\n- Wrong totals\./);
  assert.match(both, /kind is security for a security fault and bug for any other fault/);
  assert.match(both, /"kind":"security\|bug"/);
  assert.match(both, /Fifteen findings at most/);
  assert.doesNotMatch(both, /KIND|MAX_FINDINGS|SEVERITY_BLOCKER/);
  assert.match(confirmSystem("Shop"), /^You check one finding another reviewer made about Shop/);
});

test("the PR review reads its area rules from a folder and a character budget, both checked", () => {
  assert.equal(DEFAULTS.pr_review.areas_dir, ".claude/rules");
  assert.equal(DEFAULTS.pr_review.rule_chars, 6000);
  const config = resolveConfig({ pr_review: { areas_dir: "docs/areas", rule_chars: 0 } });
  assert.equal(config.pr_review.areas_dir, "docs/areas");
  assert.equal(config.pr_review.rule_chars, 0);
  assert.throws(() => resolveConfig({ pr_review: { areas_dir: "../outside" } }), /pr_review\.areas_dir/);
  assert.throws(() => resolveConfig({ pr_review: { areas_dir: "" } }), /pr_review\.areas_dir/);
  assert.throws(() => resolveConfig({ pr_review: { rule_chars: -1 } }), /pr_review\.rule_chars/);
  assert.throws(() => resolveConfig({ pr_review: { rule_chars: 1.5 } }), /pr_review\.rule_chars/);
});

test("replies have their own per pull request limit, output budget and spend cap, all checked", () => {
  assert.equal(DEFAULTS.pr_review.reply_max_per_pr, 10);
  assert.equal(DEFAULTS.pr_review.reply_output_tokens, 1500);
  assert.equal(capFor(parseSettings({ caps: { pr_reply: 0.5 } }), "pr_reply"), 0.5);
  const config = resolveConfig({ pr_review: { reply_max_per_pr: 0, reply_output_tokens: 800 } });
  assert.deepEqual([config.pr_review.reply_max_per_pr, config.pr_review.reply_output_tokens], [0, 800]);
  assert.throws(() => resolveConfig({ pr_review: { reply_max_per_pr: -1 } }), /pr_review\.reply_max_per_pr/);
  assert.throws(() => resolveConfig({ pr_review: { reply_output_tokens: 100 } }), /pr_review\.reply_output_tokens/);
});

test("fix_issues has small caps, no test command until the repository names one, and checks its keys", () => {
  assert.deepEqual(DEFAULTS.fix_issues, {
    label: "codehawk-fix", base_branch: "", output_tokens: 16_000,
    context_tokens: 40_000, max_issues: 5, test_commands: [], test_env: [],
    test_timeout_seconds: 600, deny_paths: [],
  });
  const config = resolveConfig({ fix_issues: { base_branch: "develop", test_commands: [{ paths: ["**/*.test.ts"], run: ["npx", "vitest", "run"] }], test_env: ["DATABASE_URL"] } });
  assert.equal(config.fix_issues.base_branch, "develop");
  assert.throws(() => resolveConfig({ fix_issues: { test_commands: [{ paths: ["**"], run: "npm test" }] } }), /fix_issues\.test_commands/);
  assert.throws(() => resolveConfig({ fix_issues: { test_commands: [{ paths: [], run: ["npm"] }] } }), /fix_issues\.test_commands/);
  assert.throws(() => resolveConfig({ fix_issues: { test_env: ["GITHUB_TOKEN"] } }), /fix_issues\.test_env/);
  assert.throws(() => resolveConfig({ fix_issues: { base_branch: "main; rm" } }), /fix_issues\.base_branch/);
  assert.throws(() => resolveConfig({ fix_issues: { max_issues: 21 } }), /fix_issues\.max_issues/);
  assert.throws(() => resolveConfig({ fix_issues: { label: "" } }), /fix_issues\.label/);
  assert.equal(capFor(parseSettings({ caps: { fix_issues: 2 } }), "fix_issues"), 2);
});

test("the auto fix severities accept blocker, small and theoretical and nothing else", () => {
  assert.deepEqual(resolveConfig({ weekly: { auto_fix_severities: ["blocker", "small", "theoretical"] } }).weekly.auto_fix_severities, ["blocker", "small", "theoretical"]);
  assert.throws(() => resolveConfig({ weekly: { auto_fix_severities: ["urgent"] } }), /blocker, small or theoretical/);
});
