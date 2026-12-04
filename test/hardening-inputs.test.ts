import { test, expect, onTestFinished } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const yaml = readFileSync(new URL("../.github/workflows/browser-flows.yml", import.meta.url), "utf8");
function script(name: string) {
  const start = yaml.indexOf(`      - name: ${name}\n`);
  const end = yaml.indexOf("\n      - name:", start + 1);
  const step = yaml.slice(start, end < 0 ? undefined : end);
  return step.slice(step.indexOf("        run: |\n") + "        run: |\n".length).split("\n").map((line) => line.slice(10)).join("\n");
}
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "hardening-inputs-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, "github-env");
  await writeFile(envFile, "");
  return { dir, envFile, env: { PATH: process.env.PATH!, GITHUB_WORKSPACE: dir, RUNNER_TEMP: dir, GITHUB_ENV: envFile } };
}
test("install argv stays data inside the secret-free container command", async () => {
  const f = await fixture();
  const recorded = join(f.dir, "docker-args");
  const marker = join(f.dir, "executed");
  const args = ["npm", "run", `$(touch ${marker})`, "a b"];
  const run = spawnSync("bash", ["-e", "-c", 'docker() { printf "%s\\n" "$@" > "$DOCKER_ARGS"; }\n' + script("Install dependencies without secrets")], {
    env: { ...f.env, INSTALL_COMMAND: JSON.stringify(args), INSTALL_IMAGE: "node:24-bookworm", DOCKER_ARGS: recorded }, encoding: "utf8",
  });
  expect(run.status, run.stderr).toBe(0);
  expect(readFileSync(recorded, "utf8").trim().split("\n")).toEqual(["run", "--rm", "-v", `${f.dir}:/work`, "-w", "/work", "node:24-bookworm", ...args]);
  expect(existsSync(marker)).toBe(false);
  for (const value of ["bad", "{}", "[]", '["npm",1]', '[""]', '["npm","\\u0000"]']) {
    const bad = spawnSync("bash", ["-e", "-c", 'docker() { exit 99; }\n' + script("Install dependencies without secrets")], { env: { ...f.env, INSTALL_COMMAND: value, INSTALL_IMAGE: "node:24-bookworm" }, encoding: "utf8" });
    expect(bad.status).not.toBe(0);
    expect(bad.status).not.toBe(99);
  }
});
test("application settings are masked and use a random delimiter for multiline values", async () => {
  const f = await fixture();
  const value = "fixture-value\nEOF\nNEXT=not-an-assignment";
  const result = spawnSync("bash", ["-e", "-c", script("Load application settings")], { env: { ...f.env, APPLICATION_ENV: "DATABASE_URL", CODEHAWK_APPLICATION_ENV: JSON.stringify({ DATABASE_URL: value }) }, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("::add-mask::fixture-value%0AEOF%0ANEXT=not-an-assignment\n");
  const lines = readFileSync(f.envFile, "utf8").split("\n");
  expect(lines[0]).toMatch(/^DATABASE_URL<<[a-f0-9-]{36}$/);
  expect(lines.slice(1, -2).join("\n")).toBe(value);
  expect(lines.at(-2)).toBe(lines[0]!.split("<<")[1]);
});
test("invalid settings are rejected before any settings or masks are emitted", async () => {
  const f = await fixture();
  for (const [allowed, values] of [["DATABASE_URL", { OTHER: "fixture" }], ["BAD-NAME", { "BAD-NAME": "fixture" }], ["DATABASE_URL", { DATABASE_URL: 1 }], ["GITHUB_TOKEN", { GITHUB_TOKEN: "fixture" }], ["PATH", { PATH: "fixture" }], ["DATABASE_URL", []]] as const) {
    const run = spawnSync("bash", ["-e", "-c", script("Load application settings")], { env: { ...f.env, APPLICATION_ENV: allowed, CODEHAWK_APPLICATION_ENV: JSON.stringify(values) }, encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(readFileSync(f.envFile, "utf8")).toBe("");
  }
});
