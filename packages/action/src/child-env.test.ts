import { test } from "vitest";
import assert from "node:assert/strict";
import { ALWAYS, childEnv, ChildEnvError } from "./child-env.ts";

const env = { PATH: "/bin", HOME: "/home/runner", CI: "true", DATABASE_URL: "postgres://localhost/x", GITHUB_TOKEN: "ghs_x", OTHER: "o" };

test("a child process gets PATH, HOME and CI plus only the variables named, when they are set", () => {
  assert.deepEqual(ALWAYS, ["PATH", "HOME", "CI"]);
  assert.deepEqual(childEnv(env, ["DATABASE_URL", "NOT_SET"]), { PATH: "/bin", HOME: "/home/runner", CI: "true", DATABASE_URL: "postgres://localhost/x" });
  assert.deepEqual(childEnv({ PATH: "/bin" }), { PATH: "/bin" });
});

test("a name the bot keeps for itself, or that is not a variable name, is refused by name", () => {
  for (const name of ["GITHUB_TOKEN", "GITHUB_OUTPUT", "ACTIONS_RUNTIME_TOKEN", "RUNNER_TEMP", "CODEHAWK_GATEWAY_TOKEN",
    "CODEHAWK_S3_SECRET_ACCESS_KEY", "FLOWS_MODEL", "INPUT_GITHUB-TOKEN", "CODEHAWK_BOT_LOGIN", "database_url", "A B", ""]) {
    assert.throws(() => childEnv(env, [name]), (error) => error instanceof ChildEnvError && error.message.includes(`"${name}"`), name);
  }
});
