import { test } from "vitest";
import assert from "node:assert/strict";
import { ownBotLogin } from "./github.ts";
import { loadConfig } from "./config.ts";
import { mentions, parseFixCommand, skipReason } from "./pr-reply.ts";

test("settings fallback warns and reads the old file only when the new one is absent", () => {
  const current = ".github/codehawk.json";
  assert.equal(loadConfig(undefined, { exists: () => true, read: (p: string) => { assert.equal(p, current); return '{"project":"new"}'; } }).project, "new");
  assert.equal(loadConfig("custom.json", { exists: () => false }).project, "this repository");
});

test("legacy commands warn and bare mentions of the unrelated user are ignored", () => {
  const bot = "codehawk-app[bot]";
  for (const body of ["@codehawk explain this", "thanks @codehawk.", "@codehawk fix", "@codehawk fix check 777"]) {
    assert.equal(mentions(body, bot), false);
    assert.equal(parseFixCommand(body, bot), null);
    assert.equal(skipReason("issue_comment", { issue: { pull_request: {} }, comment: { body, user: { type: "User" } } }, bot), "no mention");
  }
  assert.equal(mentions("@codehawk fix", "codehawk[bot]"), false);
  assert.equal(parseFixCommand("@codehawk fix", "codehawk[bot]"), null);
});

test("the App owns earlier review comments but not the unrelated login", () => {
  assert.equal(ownBotLogin("codehawk-app[bot]", "codehawk-app[bot]"), true);
  assert.equal(ownBotLogin("codehawk[bot]", "codehawk-app[bot]"), false);
});
