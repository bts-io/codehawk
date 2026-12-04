import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "vitest";

const root = new URL("../", import.meta.url);
const reference = /mcr\.microsoft\.com\/playwright:[A-Za-z0-9._-]+(@sha256:[a-f0-9]{64})?/g;

test("every Playwright image reference is pinned by digest", () => {
  const files = execFileSync("git", ["ls-files", "--", ".github", "actions", "docs", "packages/action/src", "packages/action/dist"],
    { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  const loose: string[] = [];
  let pinned = 0;
  for (const file of files) {
    const text = readFileSync(new URL(file, root), "utf8");
    for (const match of text.matchAll(reference)) {
      if (match[1]) pinned++;
      else loose.push(`${file}: ${match[0]}`);
    }
  }
  assert.deepEqual(loose, []);
  assert.ok(pinned > 0, "expected at least one pinned Playwright image");
});
