import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("GitHub CI pulls the pinned isolation fixture before running the suite", () => {
  const isolationTest = read("packages/action/src/inference-isolation.test.ts");
  const image = /const pinnedImage = "([^"]+)"/.exec(isolationTest)?.[1];
  assert.ok(image, "the isolation test must declare its pinned image");
  assert.match(image, /@sha256:[0-9a-f]{64}$/);
  const workflow = read(".github/workflows/repository-ci.yml");
  const pull = workflow.indexOf(`run: docker pull ${image}`);
  const verify = workflow.indexOf("run: bun run verify");
  assert.ok(pull >= 0 && verify > pull, "GitHub CI must pull the isolation fixture first");
});

test("only Forgejo CI skips the Docker isolation test", () => {
  assert.match(read(".forgejo/workflows/ci.yml"), /^      CODEHAWK_SKIP_DOCKER_ISOLATION: '1'\n/m);
  assert.doesNotMatch(read(".github/workflows/repository-ci.yml"), /CODEHAWK_SKIP_DOCKER_ISOLATION/);
  assert.match(read(".github/workflows/repository-ci.yml"), /docker pull public\.ecr\.aws\/docker\/library\/node@sha256:[a-f0-9]{64}/);
});
