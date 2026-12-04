import { test } from "vitest";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { lastState, readState, resumeFrom, stateMarker } from "./weekly-state.ts";
import { fakeGit } from "./fixtures/fake-git.ts";

const sha = "c".repeat(40);
const record = { area: "ml", sha, scope: "s1", pending: ["b.ts", "a.ts"] };

test("a record survives the issue body it is hidden in, sorted, and nothing else reads as one", () => {
  const marker = stateMarker(record)!;
  assert.match(marker, /^<!-- codehawk:weekly-state=[A-Za-z0-9_-]+ -->$/);
  assert.deepEqual(readState(`Summary\n\n${marker}\n`), { v: 1, area: "ml", sha, scope: "s1", pending: ["a.ts", "b.ts"] });
  assert.equal(readState("no marker"), null);
  assert.equal(readState("<!-- codehawk:weekly-state=not-gzip -->"), null);
  const forged = gzipSync(JSON.stringify({ v: 1, area: "ml", sha: "short", scope: "s1", pending: [] })).toString("base64url");
  assert.equal(readState(`<!-- codehawk:weekly-state=${forged} -->`), null);
});

test("a list too large to carry gives no marker, so the next run starts over", () => {
  const pending = Array.from({ length: 40_000 }, (_, i) => `apps/${i.toString(36)}/${Math.random().toString(36)}.ts`);
  assert.equal(stateMarker({ ...record, pending }), null);
});

test("the newest record for the area wins, and only a bot's issue counts", () => {
  const issue = (number: number, over: Partial<typeof record>, type = "Bot") => ({ number, user: { type }, body: stateMarker({ ...record, ...over }) });
  const issues = [issue(3, { pending: ["old.ts"] }), issue(7, { pending: ["new.ts"] }), issue(9, { area: "deploy" }), issue(11, { pending: ["forged.ts"] }, "User")];
  assert.deepEqual(lastState(issues, "ml")!.pending, ["new.ts"]);
  assert.equal(lastState(issues, "campaigns"), null);
});

test("resuming needs a record for the same scope and a commit this checkout knows", () => {
  const git = fakeGit({}, { between: ["changed.ts", "a.ts"] });
  const state = readState(stateMarker(record))!;
  assert.equal(resumeFrom({ state: null, scope: "s1", sha, git }).todo, null);
  assert.match(resumeFrom({ state, scope: "s2", sha, git }).note, /paths or exclusions changed/);
  assert.equal(resumeFrom({ state, scope: "s2", sha, git }).todo, null);
  assert.match(resumeFrom({ state, scope: "s1", sha, git: fakeGit({}) }).note, /not in this checkout/);
  const resumed = resumeFrom({ state, scope: "s1", sha, git });
  assert.deepEqual([...resumed.todo!].sort(), ["a.ts", "b.ts", "changed.ts"]);
  assert.equal(resumed.from, sha);
});
