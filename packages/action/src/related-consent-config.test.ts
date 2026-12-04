import { test } from "vitest";
import assert from "node:assert/strict";
import { DEFAULTS, resolveConfig } from "./config.ts";

test("related_context.allow defaults to an empty list", () => {
  assert.deepEqual(DEFAULTS.related_context, { allow: [] });
  assert.deepEqual(resolveConfig({}).related_context, { allow: [] });
});

test("a repository can name the callers it shares context with, exactly or by owner wildcard", () => {
  const config = resolveConfig({ related_context: { allow: ["octo-org/widgets", "octo-org/*"], _comment: "shared with the web app" } });
  assert.deepEqual(config.related_context.allow, ["octo-org/widgets", "octo-org/*"]);
});

test("related_context must be an object and allow a list of up to 20 distinct owner/repository or owner/* names", () => {
  assert.throws(() => resolveConfig({ related_context: [] }), /related_context must be an object/);
  assert.throws(() => resolveConfig({ related_context: { allow: "octo-org/widgets" } }), /related_context\.allow must be up to 20 distinct owner\/repository or owner\/\* names/);
  assert.throws(() => resolveConfig({ related_context: { allow: ["widgets"] } }), /related_context\.allow must be/);
  assert.throws(() => resolveConfig({ related_context: { allow: ["octo-org/wid*"] } }), /related_context\.allow must be/);
  assert.throws(() => resolveConfig({ related_context: { allow: ["*/*"] } }), /related_context\.allow must be/);
  assert.throws(() => resolveConfig({ related_context: { allow: ["octo-org/a", "OCTO-ORG/A"] } }), /related_context\.allow must be/);
  assert.throws(() => resolveConfig({ related_context: { allow: Array.from({ length: 21 }, (_, i) => `octo-org/r${i}`) } }), /related_context\.allow must be/);
  assert.doesNotThrow(() => resolveConfig({ related_context: { allow: Array.from({ length: 20 }, (_, i) => `octo-org/r${i}`) } }));
  assert.throws(() => resolveConfig({ related_context: { deny: [] } }), /Unknown config key related_context\.deny/);
});
