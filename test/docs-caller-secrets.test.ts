import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "vitest";

const docs = new URL("../docs/", import.meta.url);
const fencedBlock = /^\s*(`{3,}|~{3,})\s*(.*)$/;
const numberedSecret = /(?:^|[{,])\s*["']?CODEHAWK_CREDENTIAL_\w+["']?\s*:|\bsecrets\s*(?:\.\s*|\[\s*["'])CODEHAWK_CREDENTIAL_\w+/i;

test("caller examples use standard provider secrets", () => {
  const violations: string[] = [];

  for (const file of readdirSync(docs).filter((name) => name.endsWith(".md")).sort()) {
    let fence: { marker: string; yaml: boolean } | undefined;
    const lines = readFileSync(new URL(file, docs), "utf8").split(/\r?\n/);

    for (const [index, line] of lines.entries()) {
      const [, marker, info] = fencedBlock.exec(line) ?? [];
      if (fence) {
        // A fence can only close with at least as many of the same marker.
        if (marker?.startsWith(fence.marker) && !info?.trim()) {
          fence = undefined;
        } else if (fence.yaml && numberedSecret.test(line.replace(/(?:^|\s)#.*$/, ""))) {
          violations.push(`docs/${file}:${index + 1}`);
        }
        continue;
      }

      if (marker) {
        fence = { marker, yaml: /^ya?ml(?:\s|$)/i.test(info ?? "") };
      }
    }

  }

  assert.deepEqual(violations, [], "Forward provider secrets in caller examples");
});
