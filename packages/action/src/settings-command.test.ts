import { describe, expect, it } from "vitest";
import {
  main, parseSettingsCommand, runSettingsCommand, settingsHelp,
  SETTINGS_REPLY_MARKER, SETTINGS_CHANGE_MARKER, SETTINGS_REPLY_LIMIT, SETTINGS_CHANGE_LIMIT, SETTINGS_WINDOW_SECONDS, SETTINGS_PULL_TITLE, SETTINGS_PULL_BODY,
} from "./settings-command.ts";
import type { UpsertResult } from "../../shared/src/setup-pr.ts";
import { upsertSetupPullRequest } from "../../shared/src/setup-pr.ts";
import { skipReason, parseFixCommand } from "./pr-reply.ts";

// Contract #17: change settings from a comment.

const BOT = "codehawk-app[bot]";
const REPO = "octo-org/widgets";
const MAIN_SHA = "a".repeat(40);
const PULL_SHA = "b".repeat(40);
const NOW = new Date("2026-11-23T12:00:00Z");
const PULL_URL = `https://github.com/${REPO}/pull/12`;

describe("parseSettingsCommand", () => {
  const p = (line: string) => parseSettingsCommand(line, BOT);

  it("is null for anything that is not a settings command", () => {
    for (const body of ["", "settings model openai gpt-5.6-sol", "@codehawk-app fix", "@codehawk-app what about settings?", "hello @codehawk-app settings help",
      "@codehawk-apps settings help", "@someone settings help", "@codehawk-app settingsx"]) {
      expect(p(body), body).toBeNull();
    }
    expect(parseSettingsCommand("@codehawk-app settings help", undefined)).toBeNull();
  });

  it("reads only the first non-blank line, ignores case and spacing in keywords, keeps values as typed", () => {
    expect(p("\n\n  @CodeHawk-App   Settings   MODEL  OpenAI   gpt-5.6-sol  \nmore text @codehawk-app settings cap pr_review 1"))
      .toEqual({ kind: "model", provider: "openai", model: "gpt-5.6-sol" });
    expect(p("@codehawk-app settings model openai GPT-5.6-SOL")).toEqual({ kind: "model", provider: "openai", model: "GPT-5.6-SOL" });
  });

  it("strips zero-width characters, so a command copied from a Code Hawk reply still parses", () => {
    expect(p("@\u200bcodehawk-app settings cap pr_review 2")).toEqual({ kind: "cap", job: "pr_review", value: 2 });
    expect(p("\ufeff@codehawk-app\u200d settings help")).toEqual({ kind: "help" });
  });

  it("parses help", () => {
    expect(p("@codehawk-app settings")).toEqual({ kind: "help" });
    expect(p("@codehawk-app settings HELP")).toEqual({ kind: "help" });
  });

  it("parses model commands for the three direct providers and Cloudflare", () => {
    expect(p("@codehawk-app settings model anthropic claude-opus-5")).toEqual({ kind: "model", provider: "anthropic", model: "claude-opus-5" });
    expect(p("@codehawk-app settings model google gemini-3.7-flash")).toEqual({ kind: "model", provider: "google", model: "gemini-3.7-flash" });
    expect(p("@codehawk-app settings model cloudflare Acct_1 gw-2 Anthropic claude-opus-5")).toEqual({
      kind: "model", provider: "cloudflare", model: "claude-opus-5", cloudflare: { account_id: "Acct_1", gateway_id: "gw-2", upstream: "anthropic" },
    });
  });

  it("parses job and cap commands", () => {
    expect(p("@codehawk-app settings job PR_Review gpt-5.6-luna")).toEqual({ kind: "job", role: "pr_review", model: "gpt-5.6-luna" });
    expect(p("@codehawk-app settings job weekly_confirm Default")).toEqual({ kind: "job", role: "weekly_confirm", model: null });
    expect(p("@codehawk-app settings cap pr_reply 0.25")).toEqual({ kind: "cap", job: "pr_reply", value: 0.25 });
    expect(p("@codehawk-app settings cap fix_issues_per_issue 10000")).toEqual({ kind: "cap", job: "fix_issues_per_issue", value: 10000 });
    expect(p("@codehawk-app settings cap weekly NONE")).toEqual({ kind: "cap", job: "weekly", value: null });
  });

  it("marks malformed commands invalid with one reason", () => {
    const cases: [string, string][] = [
      ["@codehawk-app settings model", "usage"],
      ["@codehawk-app settings model openai", "usage"],
      ["@codehawk-app settings model openai gpt-5.6-sol extra", "usage"],
      ["@codehawk-app settings set model gpt", "usage"],
      ["@codehawk-app settings model openai-compatible m", "provider"],
      ["@codehawk-app settings model azure m", "provider"],
      ["@codehawk-app settings model cloudflare a b mistral m", "provider"],
      ["@codehawk-app settings model cloudflare a/b g openai gpt-5.6-sol", "gateway"],
      ["@codehawk-app settings model cloudflare a g openai", "usage"],
      [`@codehawk-app settings model cloudflare ${"a".repeat(65)} g openai gpt-5.6-sol`, "gateway"],
      ["@codehawk-app settings model openai -gpt", "model_name"],
      ["@codehawk-app settings model openai gpt`x", "model_name"],
      ["@codehawk-app settings job reviewer gpt-5.6-sol", "role"],
      ["@codehawk-app settings job pr_review", "usage"],
      ["@codehawk-app settings cap reviews 1", "cap_job"],
      ["@codehawk-app settings cap pr_review 0", "amount"],
      ["@codehawk-app settings cap pr_review 0.00", "amount"],
      ["@codehawk-app settings cap pr_review -1", "amount"],
      ["@codehawk-app settings cap pr_review 1.234", "amount"],
      ["@codehawk-app settings cap pr_review 10000.01", "amount"],
      ["@codehawk-app settings cap pr_review 1e3", "amount"],
      ["@codehawk-app settings cap pr_review $5", "amount"],
      ["@codehawk-app settings cap pr_review 01", "amount"],
      ["@codehawk-app settings cap pr_review", "usage"],
      [`@codehawk-app settings help ${"x".repeat(300)}`, "too_long"],
    ];
    for (const [line, reason] of cases) expect(p(line), line).toEqual({ kind: "invalid", reason });
  });

  it("has no way to name another repository, branch, path, key or secret", () => {
    for (const line of ["@codehawk-app settings model openai gpt-5.6-sol repo other/repo", "@codehawk-app settings branch main",
      "@codehawk-app settings file .github/workflows/x.yml", "@codehawk-app settings secret CODEHAWK_OPENAI_API_KEY sk-1",
      "@codehawk-app settings credential 2", "@codehawk-app settings base_url https://evil.example"]) {
      expect(p(line), line).toEqual({ kind: "invalid", reason: "usage" });
    }
  });
});

describe("the other comment flows leave settings commands alone", () => {
  it("the reply job skips a settings command and the fix parser does not read it", () => {
    const event = { comment: { id: 1, body: "@codehawk-app settings cap pr_review 2", user: { login: "alice", type: "User" } }, issue: { number: 5, pull_request: { url: "x" } } };
    expect(skipReason("issue_comment", event, BOT)).toBe("settings command");
    expect(parseFixCommand(event.comment.body, BOT)).toBeNull();
  });
});

describe("settingsHelp", () => {
  it("lists every command, job, cap and model, and links the reference", () => {
    const help = settingsHelp(BOT);
    expect(help).toBe([
      "Code Hawk settings commands. Put the command on the first line of a new comment. Each command opens a pull request that changes `.github/codehawk.json`, or adds a commit to the open setup pull request. Only people with write access to this repository can use them.",
      "",
      "- `@codehawk-app settings model <provider> <model>` sets the provider and the default model. Providers: `openai`, `anthropic`, `google`.",
      "- `@codehawk-app settings model cloudflare <account-id> <gateway-id> <upstream> <model>` uses Cloudflare AI Gateway. Upstreams: `openai`, `anthropic`, `google`.",
      "- `@codehawk-app settings job <job> <model>` sets the model for one job. `@codehawk-app settings job <job> default` goes back to the default model.",
      "- `@codehawk-app settings cap <cap> <usd>` sets a spend cap in US dollars. `@codehawk-app settings cap <cap> none` removes the cap.",
      "- `@codehawk-app settings help` shows this list.",
      "",
      "Jobs: `pr_review`, `pr_summary`, `pr_reply`, `weekly_security`, `weekly_bug`, `weekly_confirm`, `fix_issues`, `flows_plan`, `flows_driver`, `flows_diagnosis`.",
      "Caps: `pr_review`, `pr_reply`, `weekly`, `fix_issues`, `fix_issues_per_issue`, `flows`.",
      "Models for openai: `gpt-5.6-sol`, `gpt-5.6-luna`.",
      "Models for anthropic: `claude-opus-5`, `claude-sonnet-5`, `claude-haiku-4-5`, `claude-opus-4-8`, `claude-sonnet-4-6`.",
      "Models for google: `gemini-3.7-flash`, `gemini-3.5-flash-lite`.",
      "",
      "Keys stay in Actions secrets and never belong in a comment. Reference: https://codehawk.app/docs/workflows/settings-commands/",
    ].join("\n"));
    expect(help).not.toMatch(/[\u2013\u2014;]/);
  });
});

// A fake for the GitHub client and the shared setup pull request writer.

type Opts = {
  permission?: string | 404; live?: Record<string, unknown> | 404; pull?: Record<string, unknown>; repoInfo?: Record<string, unknown>;
  emptyRepo?: boolean; recent?: Record<string, unknown>[]; files?: Record<string, string | Record<string, unknown>>;
  setupPull?: { number: number; url: string; headSha: string } | null | "error"; upsert?: Record<string, unknown>;
};
const status = (code: number) => Object.assign(new Error(`HTTP ${code}`), { status: code });
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const file = (content: string) => ({ type: "file", encoding: "base64", size: Buffer.byteLength(content), content: b64(content) });

function fakes(o: Opts = {}, body = "@codehawk-app settings model openai gpt-5.6-sol") {
  const calls: string[] = [];
  const comments: { number: number; body: string }[] = [];
  const upserts: Record<string, unknown>[] = [];
  const finds: string[] = [];
  const github = {
    async request(method: string, path: string) {
      calls.push(`${method} ${path}`);
      const base = `/repos/${REPO}`;
      if (method === "GET" && path.startsWith(`${base}/issues/comments?`)) return { status: 200, data: o.recent ?? [] };
      if (method === "GET" && path === `${base}/collaborators/alice/permission`) {
        if (o.permission === 404) throw status(404);
        return { status: 200, data: { permission: o.permission ?? "write" } };
      }
      if (method === "GET" && path === `${base}/issues/comments/77`) {
        if (o.live === 404) throw status(404);
        return { status: 200, data: o.live ?? { id: 77, body, user: { login: "alice", type: "User" } } };
      }
      if (method === "GET" && path === `${base}/pulls/5`) return { status: 200, data: o.pull ?? { number: 5, head: { repo: { full_name: REPO } } } };
      if (method === "GET" && path === base) return { status: 200, data: { default_branch: "main", archived: false, ...o.repoInfo } };
      if (method === "GET" && path === `${base}/git/ref/heads/main`) {
        if (o.emptyRepo) throw status(409);
        return { status: 200, data: { object: { sha: MAIN_SHA } } };
      }
      const content = /^\/repos\/octo-org\/widgets\/contents\/(\.github\/[a-z-]+\.json)\?ref=([0-9a-f]{40})$/.exec(path);
      if (method === "GET" && content) {
        const found = o.files?.[`${content[2]}:${content[1]}`];
        if (found === undefined) throw status(404);
        return { status: 200, data: typeof found === "string" ? file(found) : found };
      }
      throw status(599);
    },
    async comment(number: number, text: string) { comments.push({ number, body: text }); return { id: 1, url: "https://github.com/octo-org/widgets/issues/5#issuecomment-1" }; },
  };
  const writer = {
    async findSetupPull(repository: string) { finds.push(repository); return o.setupPull === undefined ? null : o.setupPull; },
    async upsert(input: Record<string, unknown>) {
      upserts.push(input);
      return (o.upsert ?? { ok: true, created: o.setupPull ? false : true, number: 12, url: PULL_URL }) as UpsertResult;
    },
  };
  return { github, writer, calls, comments, upserts, finds };
}

function event(body: string, over: Record<string, unknown> = {}) {
  return { action: "created", issue: { number: 5 }, comment: { id: 77, body, user: { login: "alice", type: "User" } }, sender: { login: "alice", type: "User" }, ...over };
}

async function run(body: string, o: Opts = {}, ev: Record<string, unknown> = event(body), eventName = "issue_comment") {
  const f = fakes(o, body);
  const result = await runSettingsCommand({ github: f.github, writer: f.writer, repo: REPO, eventName, event: ev, botLogin: BOT, now: () => NOW, log: () => {} });
  return { ...f, result };
}
const replyOf = (f: { comments: { number: number; body: string }[] }) => {
  expect(f.comments).toHaveLength(1);
  expect(f.comments[0]!.number).toBe(5);
  return f.comments[0]!.body;
};
const tail = `\n\n${SETTINGS_REPLY_MARKER}`;
const changeTail = `\n\n${SETTINGS_REPLY_MARKER}\n${SETTINGS_CHANGE_MARKER}`;
const CMD = "@codehawk-app settings model openai gpt-5.6-sol";

describe("runSettingsCommand: events that get no reply and no API call", () => {
  it("ignores edited and deleted comments, other events, bots, a sender who is not the author and non-commands", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      [CMD, event(CMD, { action: "edited" }), "issue_comment"],
      [CMD, event(CMD, { action: "deleted" }), "issue_comment"],
      [CMD, event(CMD), "pull_request_review_comment"],
      [CMD, event(CMD, { comment: { id: 77, body: CMD, user: { login: "helper[bot]", type: "Bot" } }, sender: { login: "helper[bot]", type: "Bot" } }), "issue_comment"],
      [CMD, event(CMD, { comment: { id: 77, body: CMD, user: { login: "renovate", type: "Bot" } }, sender: { login: "renovate", type: "Bot" } }), "issue_comment"],
      [CMD, event(CMD, { sender: { login: "mallory", type: "User" } }), "issue_comment"],
      ["thanks @codehawk-app", event("thanks @codehawk-app"), "issue_comment"],
    ];
    for (const [body, ev, name] of cases) {
      const f = await run(body, {}, ev, name);
      expect(f.result.outcome, JSON.stringify(ev)).toBe("ignored");
      expect(f.calls).toEqual([]);
      expect(f.comments).toEqual([]);
    }
  });
});

describe("runSettingsCommand: rate limits per repository", () => {
  const own = (minutesAgo: number, change: boolean) => ({
    user: { login: BOT, type: "Bot" }, created_at: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
    body: `x\n\n${SETTINGS_REPLY_MARKER}${change ? `\n${SETTINGS_CHANGE_MARKER}` : ""}`,
  });

  it("uses one hour, 30 replies and 10 changes", () => {
    expect([SETTINGS_WINDOW_SECONDS, SETTINGS_REPLY_LIMIT, SETTINGS_CHANGE_LIMIT]).toEqual([3600, 30, 10]);
  });

  it("lets a writer change settings and reply after 30 non-writer refusals", async () => {
    const recent: Record<string, unknown>[] = [];
    for (let i = 0; i < 30; i++) {
      const refused = await run(CMD, { permission: "read", recent });
      expect(refused.result).toMatchObject({ outcome: "not_writer", replied: true });
      expect(replyOf(refused)).toBe(`Only people with write access to this repository can change Code Hawk settings.${tail}`);
      expect(refused.upserts).toEqual([]);
      recent.unshift({ ...own(0, false), body: refused.comments[0]!.body });
    }
    expect(recent).toHaveLength(30);
    const f = await run(CMD, { recent });
    expect(f.result).toEqual({ outcome: "opened", replied: true, pull: { number: 12, url: PULL_URL } });
    expect(f.upserts).toHaveLength(1);
    expect(f.upserts[0]!.files).toEqual([{ path: ".github/codehawk.json", content: `${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol" }, null, 2)}\n` }]);
    expect(replyOf(f)).toContain(`Code Hawk opened [#12](${PULL_URL}) to set the default model to openai gpt-5.6-sol.`);
    expect(replyOf(f)).toContain(changeTail);
  });

  it("checks permission but gives non-writers no reply or write at or past the reply limit", async () => {
    for (const count of [30, 31]) {
      for (const permission of ["read", "triage", "none", 404] as const) {
        const f = await run(CMD, { permission, recent: Array.from({ length: count }, () => own(5, false)) });
        expect(f.result).toMatchObject({ outcome: "ignored", replied: false, reason: "reply_limit" });
        expect(f.calls).toEqual([
          `GET /repos/${REPO}/issues/comments?sort=created&direction=desc&since=${encodeURIComponent("2026-11-23T11:00:00.000Z")}&per_page=100&page=1`,
          `GET /repos/${REPO}/collaborators/alice/permission`,
        ]);
        expect(f.comments).toEqual([]);
        expect(f.finds).toEqual([]);
        expect(f.upserts).toEqual([]);
      }
    }
  });

  it("keeps the writer change limit after the reply limit is reached", async () => {
    const recent = [...Array.from({ length: 10 }, () => own(5, true)), ...Array.from({ length: 21 }, () => own(5, false))];
    const f = await run(CMD, { recent });
    expect(f.result).toMatchObject({ outcome: "rate_limited", replied: true });
    expect(replyOf(f)).toBe(`Code Hawk already made 10 settings changes in this repository in the last hour. Try again later.${tail}`);
    expect(f.finds).toEqual([]);
    expect(f.upserts).toEqual([]);
  });

  it("counts only Code Hawk's own marked comments created inside the hour", async () => {
    const recent = [
      ...Array.from({ length: 29 }, () => own(5, false)),
      ...Array.from({ length: 5 }, () => ({ ...own(5, false), user: { login: "alice", type: "User" } })),
      ...Array.from({ length: 5 }, () => own(61, false)),
      { ...own(5, false), user: { login: "other-app[bot]", type: "Bot" } },
    ];
    const f = await run(CMD, { recent });
    expect(f.result.outcome).toBe("opened");
  });

  it("refuses an eleventh change in an hour with a reply, after the permission check", async () => {
    const f = await run(CMD, { recent: Array.from({ length: 10 }, () => own(10, true)) });
    expect(f.result.outcome).toBe("rate_limited");
    expect(f.calls).toContain(`GET /repos/${REPO}/collaborators/alice/permission`);
    expect(replyOf(f)).toBe(`Code Hawk already made 10 settings changes in this repository in the last hour. Try again later.${tail}`);
    expect(f.upserts).toEqual([]);
  });

  it("still answers help when the change limit is reached", async () => {
    const f = await run("@codehawk-app settings help", { recent: Array.from({ length: 10 }, () => own(10, true)) });
    expect(f.result.outcome).toBe("help");
  });
});

describe("runSettingsCommand: who may change settings", () => {
  it("refuses read, triage and unknown users with a short reply and never touches the writer", async () => {
    for (const permission of ["read", "triage", "none", 404] as const) {
      const f = await run(CMD, { permission });
      expect(f.result.outcome).toBe("not_writer");
      expect(replyOf(f)).toBe(`Only people with write access to this repository can change Code Hawk settings.${tail}`);
      expect(f.finds).toEqual([]);
      expect(f.upserts).toEqual([]);
    }
  });

  it("accepts write, maintain and admin from the permission API, never from author_association", async () => {
    for (const permission of ["write", "maintain", "admin"]) expect((await run(CMD, { permission })).result.outcome).toBe("opened");
    const ev = event(CMD, { comment: { id: 77, body: CMD, author_association: "OWNER", user: { login: "alice", type: "User" } } });
    expect((await run(CMD, { permission: "read" }, ev)).result.outcome).toBe("not_writer");
  });

  it("refuses non-writers even for help", async () => {
    expect((await run("@codehawk-app settings help", { permission: "read" })).result.outcome).toBe("not_writer");
  });
});

describe("runSettingsCommand: the comment itself", () => {
  it("does nothing when the comment was deleted before the run read it", async () => {
    const f = await run(CMD, { live: 404 });
    expect(f.result.outcome).toBe("ignored");
    expect(f.comments).toEqual([]);
    expect(f.upserts).toEqual([]);
  });

  it("refuses a comment whose text or author changed after it was posted", async () => {
    for (const live of [{ id: 77, body: "@codehawk-app settings cap pr_review none", user: { login: "alice", type: "User" } }, { id: 77, body: CMD, user: { login: "bob", type: "User" } }]) {
      const f = await run(CMD, { live });
      expect(f.result.outcome).toBe("comment_changed");
      expect(replyOf(f)).toBe(`This command was edited after it was posted. Post a new comment to change settings.${tail}`);
      expect(f.upserts).toEqual([]);
    }
  });

  it("refuses commands on a pull request from a fork or a deleted fork", async () => {
    for (const pull of [{ number: 5, head: { repo: { full_name: "mallory/widgets" } } }, { number: 5, head: { repo: null } }]) {
      const f = await run(CMD, { pull }, event(CMD, { issue: { number: 5, pull_request: { url: "x" } } }));
      expect(f.result.outcome).toBe("fork_pull");
      expect(replyOf(f)).toBe(`Code Hawk does not take settings commands on pull requests from forks. Post the command on an issue or on a pull request from this repository.${tail}`);
      expect(f.upserts).toEqual([]);
    }
  });

  it("takes commands on a plain issue and on a pull request from this repository", async () => {
    expect((await run(CMD)).result.outcome).toBe("opened");
    expect((await run(CMD, {}, event(CMD, { issue: { number: 5, pull_request: { url: "x" } } }))).result.outcome).toBe("opened");
  });
});

describe("runSettingsCommand: help and invalid commands", () => {
  it("answers help with the help text", async () => {
    const f = await run("@codehawk-app settings help");
    expect(f.result.outcome).toBe("help");
    expect(replyOf(f)).toBe(`${settingsHelp(BOT)}${tail}`);
    expect(f.finds).toEqual([]);
  });

  it("answers an invalid command with its reason and the help text", async () => {
    const reasons: [string, string][] = [
      ["@codehawk-app settings frobnicate", "Code Hawk did not understand that settings command."],
      ["@codehawk-app settings model azure m", "That provider cannot be set from a comment. Use `openai`, `anthropic`, `google` or `cloudflare`."],
      ["@codehawk-app settings job reviewer m", "That is not one of the Code Hawk jobs."],
      ["@codehawk-app settings cap reviews 1", "That is not one of the Code Hawk caps."],
      ["@codehawk-app settings cap pr_review 0", "A cap is a number of US dollars above 0 and at most 10000 with up to two decimals, or `none`."],
      ["@codehawk-app settings model openai -m", "That model name is not valid."],
      ["@codehawk-app settings model cloudflare a/b g openai m", "Cloudflare account and gateway IDs use letters, digits, underscores and dashes, up to 64 characters each."],
      [`@codehawk-app settings help ${"x".repeat(300)}`, "That command line is too long."],
    ];
    for (const [body, line] of reasons) {
      const f = await run(body);
      expect(f.result.outcome, body).toBe("invalid");
      expect(replyOf(f)).toBe(`${line}\n\n${settingsHelp(BOT)}${tail}`);
      expect(f.upserts).toEqual([]);
    }
  });
});

describe("runSettingsCommand: the settings pull request", () => {
  const current = `${JSON.stringify({ provider: "anthropic", model: "claude-opus-5", caps: { pr_review: 1 } }, null, 2)}\n`;

  it("opens a new pull request from the default branch with the merged file", async () => {
    const f = await run(CMD, { files: { [`${MAIN_SHA}:.github/codehawk.json`]: current } });
    expect(f.result).toEqual({ outcome: "opened", replied: true, pull: { number: 12, url: PULL_URL } });
    expect(f.finds).toEqual([REPO]);
    expect(f.upserts).toEqual([{
      repository: REPO, defaultBranch: "main", expectedBase: MAIN_SHA, title: SETTINGS_PULL_TITLE, body: SETTINGS_PULL_BODY,
      files: [{ path: ".github/codehawk.json", content: `${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol", caps: { pr_review: 1 } }, null, 2)}\n` }],
      commitMessage: "chore(codehawk): set the default model to openai gpt-5.6-sol\n\nRequested by alice in #5.",
    }]);
    expect(replyOf(f)).toBe([
      `Code Hawk opened [#12](${PULL_URL}) to set the default model to openai gpt-5.6-sol. The new settings apply once it is merged.`,
      "",
      "Add the Actions secret `CODEHAWK_OPENAI_API_KEY` with your key if this repository does not have it yet.",
      "",
      "Weekly confirmation now uses the same model as a weekly finder. Set another one with `@codehawk-app settings job weekly_confirm <model>`.",
    ].join("\n") + changeTail);
  });

  it("names the title and body of a pull request opened by a command", () => {
    expect(SETTINGS_PULL_TITLE).toBe("Update Code Hawk settings");
    expect(SETTINGS_PULL_BODY).toBe("This pull request was opened by a Code Hawk settings command. It changes `.github/codehawk.json` only. Model keys are not part of this file: add them as Actions secrets as described in the [configuration reference](https://codehawk.app/docs/reference/config/). Later settings commands and the setup page add their changes to this pull request. Review the change, then merge it to apply the settings.");
  });

  it("adds a commit to the open setup pull request, reading the file at its head", async () => {
    const onPull = `${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" } } }, null, 2)}\n`;
    const f = await run("@codehawk-app settings cap pr_review 2.5", {
      setupPull: { number: 9, url: `https://github.com/${REPO}/pull/9`, headSha: PULL_SHA },
      files: { [`${PULL_SHA}:.github/codehawk.json`]: onPull, [`${MAIN_SHA}:.github/codehawk.json`]: current },
      upsert: { ok: true, created: false, number: 9, url: `https://github.com/${REPO}/pull/9` },
    });
    expect(f.result.outcome).toBe("added");
    expect(f.calls).not.toContain(`GET /repos/${REPO}/git/ref/heads/main`);
    expect(f.upserts[0]).toMatchObject({ expectedBase: PULL_SHA, commitMessage: "chore(codehawk): set the pr_review cap to 2.5 USD\n\nRequested by alice in #5." });
    expect((f.upserts[0]!.files as { content: string }[])[0]!.content).toBe(`${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" } }, caps: { pr_review: 2.5 } }, null, 2)}\n`);
    expect(replyOf(f)).toBe(`Code Hawk added a commit to [#9](https://github.com/${REPO}/pull/9) to set the pr_review cap to 2.5 USD. The new settings apply once it is merged.${changeTail}`);
  });

  it("writes each command's summary into the commit and the reply", async () => {
    const withConfirm = `${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" }, pr_reply: { model: "gpt-5.6-luna" } } }, null, 2)}\n`;
    const cases: [string, string][] = [
      ["@codehawk-app settings job pr_review gpt-5.6-luna", "set the pr_review model to gpt-5.6-luna"],
      ["@codehawk-app settings job pr_reply default", "use the default model for pr_reply"],
      ["@codehawk-app settings cap weekly none", "remove the weekly cap"],
      ["@codehawk-app settings cap flows 3", "set the flows cap to 3 USD"],
      ["@codehawk-app settings model cloudflare acct gw google gemini-3.7-flash", "set the default model to cloudflare google gemini-3.7-flash"],
    ];
    for (const [body, summary] of cases) {
      const f = await run(body, { files: { [`${MAIN_SHA}:.github/codehawk.json`]: withConfirm } });
      expect(f.upserts[0]!.commitMessage, body).toBe(`chore(codehawk): ${summary}\n\nRequested by alice in #5.`);
      expect(replyOf(f).split("\n")[0], body).toBe(`Code Hawk opened [#12](${PULL_URL}) to ${summary}. The new settings apply once it is merged.`);
    }
  });

  it("names the jobs a provider change moved back to the default model", async () => {
    const before = `${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol", jobs: { pr_review: { model: "gpt-5.6-luna" }, weekly_confirm: { provider: "google", model: "gemini-3.7-flash" } } }, null, 2)}\n`;
    const f = await run("@codehawk-app settings model anthropic claude-opus-5", { files: { [`${MAIN_SHA}:.github/codehawk.json`]: before } });
    expect(replyOf(f)).toBe([
      `Code Hawk opened [#12](${PULL_URL}) to set the default model to anthropic claude-opus-5. The new settings apply once it is merged.`,
      "",
      "Add the Actions secret `CODEHAWK_ANTHROPIC_API_KEY` with your key if this repository does not have it yet.",
      "",
      "These jobs now use the default model because their model is not in the new provider's list: `pr_review`.",
    ].join("\n") + changeTail);
  });

  it("starts a new file when neither file exists", async () => {
    const f = await run("@codehawk-app settings cap pr_review 1");
    expect(f.upserts[0]!.files).toEqual([{ path: ".github/codehawk.json", content: `${JSON.stringify({ caps: { pr_review: 1 } }, null, 2)}\n` }]);
  });

  it("says nothing changed when the file already holds the value, with no commit", async () => {
    const f = await run("@codehawk-app settings cap pr_review 1", { files: { [`${MAIN_SHA}:.github/codehawk.json`]: current } });
    expect(f.result.outcome).toBe("no_change");
    expect(f.upserts).toEqual([]);
    expect(replyOf(f)).toBe(`The settings already say that. Nothing changed.${tail}`);
  });

  it("refuses a settings file it cannot read as a JSON object, naming where it is", async () => {
    const bad = [
      "{ not json", "[]", file("{}") && { type: "file", encoding: "base64", size: 70_000, content: b64("{}") },
      { type: "dir" }, { type: "file", encoding: "none", size: 2_000_000 }, { type: "file", encoding: "base64", size: 2, content: Buffer.from([0xff, 0xfe]).toString("base64") },
    ];
    for (const found of bad) {
      const f = await run(CMD, { files: { [`${MAIN_SHA}:.github/codehawk.json`]: found as string } });
      expect(f.result.outcome).toBe("file_not_editable");
      expect(replyOf(f)).toBe(`The \`.github/codehawk.json\` file on the default branch is not a JSON object Code Hawk can change. Fix the file, then post the command again.${tail}`);
    }
    const f = await run(CMD, { setupPull: { number: 9, url: "u", headSha: PULL_SHA }, files: { [`${PULL_SHA}:.github/codehawk.json`]: "{" } });
    expect(replyOf(f)).toBe(`The \`.github/codehawk.json\` file in the setup pull request is not a JSON object Code Hawk can change. Fix the file, then post the command again.${tail}`);
  });

  it("answers every refusal from the settings change with its own text", async () => {
    const compatible = `${JSON.stringify({ provider: "openai-compatible", base_url: "https://llm.example.com/v1", model: "m" })}\n`;
    const locked = `${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol", jobs: { pr_reply: { provider: "google", model: "gemini-3.7-flash" }, pr_review: { fallbacks: [{ model: "gpt-5.6-luna" }] } } })}\n`;
    const cases: [string, string | undefined, string, string][] = [
      ["@codehawk-app settings model openai gpt-4o", undefined, "unknown_model", "`gpt-4o` is not in the Code Hawk model list for openai. Pick one of: `gpt-5.6-sol`, `gpt-5.6-luna`."],
      ["@codehawk-app settings job pr_review gpt-5.6-sol", undefined, "no_provider", "Choose a provider and a default model first, for example `@codehawk-app settings model openai gpt-5.6-sol`."],
      ["@codehawk-app settings job pr_review gpt-5.6-sol", compatible, "no_model_list", "Code Hawk has no model list for this provider. Edit `.github/codehawk.json` to change it."],
      ["@codehawk-app settings job pr_reply default", locked, "job_not_editable", "The `pr_reply` job sets its own provider in the settings file. Edit `.github/codehawk.json` to change it."],
      ["@codehawk-app settings model google gemini-3.7-flash", locked, "fallbacks_in_file", "The `pr_review` job has fallbacks in the settings file that use the current provider. Edit `.github/codehawk.json` to change the provider."],
      ["@codehawk-app settings job weekly_confirm gpt-5.6-sol", `${JSON.stringify({ provider: "openai", model: "gpt-5.6-sol" })}\n`, "same_confirm_model", "Weekly confirmation must use a different model from the weekly finders. Pick another model for `weekly_confirm`."],
      ["@codehawk-app settings cap pr_review 1", `${JSON.stringify({ provider: "bogus", model: "m" })}\n`, "invalid_settings", "The settings file would not be valid after this change (`provider`). Fix `.github/codehawk.json` first."],
      ["@codehawk-app settings cap pr_review 1", `${JSON.stringify({ "x`y": 1, "api@key": 1 })}\n`, "invalid_settings", "The settings file would not be valid after this change. Fix `.github/codehawk.json` first."],
    ];
    for (const [body, content, outcome, text] of cases) {
      const f = await run(body, { files: content === undefined ? {} : { [`${MAIN_SHA}:.github/codehawk.json`]: content } });
      expect(f.result.outcome, body).toBe(outcome);
      expect(replyOf(f), body).toBe(`${text}${tail}`);
      expect(f.upserts).toEqual([]);
    }
  });

  it("maps each writer refusal to a reply, and never retries", async () => {
    const cases: [Record<string, unknown> | "error", string, string][] = [
      [{ ok: false, error: "setup_branch_exists" }, "setup_branch_exists", "A `codehawk/setup` branch exists without an open pull request. Delete the branch or open its pull request, then post the command again."],
      [{ ok: false, error: "setup_branch_moved" }, "setup_branch_moved", "The settings changed while this command ran. Post the command again."],
      [{ ok: false, error: "github_error" }, "github_error", "GitHub did not respond as expected, so nothing changed. Try again shortly."],
      [{ ok: false, error: "rate_limited", retryAfter: 30 }, "github_error", "GitHub did not respond as expected, so nothing changed. Try again shortly."],
      [{ ok: false, error: "setup_pull_open" }, "github_error", "GitHub did not respond as expected, so nothing changed. Try again shortly."],
      [{ ok: false, error: "refused" }, "github_error", "GitHub did not respond as expected, so nothing changed. Try again shortly."],
      ["error", "github_error", "GitHub did not respond as expected, so nothing changed. Try again shortly."],
    ];
    for (const [result, outcome, text] of cases) {
      const f = await run(CMD, result === "error" ? { setupPull: "error" } : { upsert: result });
      expect(f.result.outcome).toBe(outcome);
      expect(f.upserts.length).toBeLessThanOrEqual(1);
      expect(replyOf(f)).toBe(`${text}${tail}`);
    }
  });

  it("refuses an archived or empty repository before reading the file", async () => {
    const archived = await run(CMD, { repoInfo: { archived: true } });
    expect(archived.result.outcome).toBe("archived");
    expect(replyOf(archived)).toBe(`This repository is archived, so its settings cannot change.${tail}`);
    const empty = await run(CMD, { emptyRepo: true });
    expect(empty.result.outcome).toBe("empty_repository");
    expect(replyOf(empty)).toBe(`This repository has no commits yet. Push a first commit, then post the command again.${tail}`);
    expect([...archived.upserts, ...empty.upserts]).toEqual([]);
  });

  it("always writes this repository's settings file and nothing else, whatever the comment says", async () => {
    const f = await run(`${CMD}\n@codehawk-app settings model openai gpt-5.6-luna repo evil/other .github/workflows/x.yml`);
    expect(f.upserts).toHaveLength(1);
    expect(f.upserts[0]!.repository).toBe(REPO);
    expect((f.upserts[0]!.files as { path: string }[]).map((x) => x.path)).toEqual([".github/codehawk.json"]);
    expect(f.calls.every((c) => c.includes(`/repos/${REPO}`))).toBe(true);
    expect(f.finds).toEqual([REPO]);
  });
});


describe("settings command corrections", () => {
  it("rejects unsafe commit logins before any call", async () => {
    for (const login of ["-alice", "a_b", "alice\nInjected", "a".repeat(40), ""]) {
      const ev = event(CMD, { sender: { login }, comment: { id: 77, body: CMD, user: { login } } });
      const f = await run(CMD, {}, ev);
      expect(f.result.outcome).toBe("ignored");
      expect(f.calls).toEqual([]);
      expect(f.upserts).toEqual([]);
    }
  });

  it("enforces the 64 KiB limit on metadata and decoded bytes", async () => {
    const exact = '{}' + ' '.repeat(65534);
    expect((await run(CMD, { files: { [`${MAIN_SHA}:.github/codehawk.json`]: exact } })).result.outcome).toBe("opened");
    for (const found of [file(exact + ' '), { ...file(exact + ' '), size: 2 }, { ...file('{}'), size: -1 }, { ...file('{}'), content: '!!!!' }]) {
      const f = await run(CMD, { files: { [`${MAIN_SHA}:.github/codehawk.json`]: found } });
      expect(f.result.outcome).toBe("file_not_editable");
      expect(f.upserts).toEqual([]);
    }
  });

  it("main refuses without a valid BOT_LOGIN", async () => {
    for (const botLogin of [undefined, "", "alice", "-bot[bot]", "Bot[bot]"]) {
      await expect(main({ GITHUB_REPOSITORY: REPO, GITHUB_EVENT_NAME: "issue_comment", GITHUB_EVENT_PATH: "unused", GITHUB_TOKEN: "fake-token", ...(botLogin === undefined ? {} : { BOT_LOGIN: botLogin }) })).rejects.toThrow(/BOT_LOGIN/);
    }
  });

  it("main logs one outcome line without comment text or tokens", async () => {
    for (const ev of [event(CMD), event(CMD, { action: "edited" })]) {
      const lines: string[] = [];
      const f = fakes();
      await main({ GITHUB_REPOSITORY: REPO, GITHUB_EVENT_NAME: "issue_comment", GITHUB_EVENT_PATH: "unused", GITHUB_TOKEN: "fake-token", BOT_LOGIN: BOT }, {
        github: f.github, writer: f.writer, readEvent: async () => ev, now: () => NOW, log: (line: string) => lines.push(line),
      });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^settings-command: (opened|ignored: [a-z_ ]+)$/);
      expect(lines[0]).not.toMatch(/alice|fake-token|gpt/);
    }
  });

  it("the real writer's default branch race reaches the reply without writes", async () => {
    const f = fakes();
    const writes: string[] = [];
    const fetcher = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (init?.method !== "GET") writes.push(String(url));
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/pulls')) return Response.json([]);
      if (path.endsWith('/git/ref/heads/codehawk/setup')) return Response.json({}, { status: 404 });
      if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: PULL_SHA } });
      throw new Error('Unexpected fake request');
    }) as typeof fetch;
    const result = await runSettingsCommand({ github: f.github, writer: { findSetupPull: f.writer.findSetupPull, upsert: (input) => upsertSetupPullRequest({ api: "https://api.github.test", token: "fake-token", fetch: fetcher }, input) }, repo: REPO, eventName: "issue_comment", event: event(CMD), botLogin: BOT, now: () => NOW, log: () => {} });
    expect(result).toMatchObject({ outcome: "setup_branch_moved", replied: true });
    expect(replyOf(f)).toBe(`The settings changed while this command ran. Post the command again.${tail}`);
    expect(writes).toEqual([]);
  });
});
