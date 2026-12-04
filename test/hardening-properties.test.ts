import assert from "node:assert/strict";
import fc from "fast-check";
import { test } from "vitest";
import { CONFIGURED_SECRET_MARKER, createConfiguredSecretRedactor } from "../packages/action/src/flows-diagnosis.ts";
import { defang } from "../packages/action/src/github.ts";
import { parsePatch } from "../packages/action/src/pr-diff.ts";
import { applyFilePatch, DiffError, parseUnifiedDiff } from "../packages/action/src/unified-diff.ts";

const runs = { numRuns: 200 };
const line = fc.string({ maxLength: 60 }).filter((value) => !/[\r\n]/.test(value));
const lines = fc.array(line, { maxLength: 6 });
const requiredLines = fc.array(line, { minLength: 1, maxLength: 6 });

test("configured secrets are redacted in raw, URL, form and JSON text", () => {
  fc.assert(fc.property(fc.string({ unit: "grapheme", maxLength: 30 }), (generated) => {
    const secret = `fixture !~()/"\\${generated}`;
    const encoded = encodeURIComponent(secret);
    const forms = [
      secret,
      encoded,
      encoded.replace(/%20/g, "+"),
      new URLSearchParams({ key: secret }).toString().slice(4),
      JSON.stringify(secret).slice(1, -1),
    ];
    const input = { logs: forms.map((form) => ({ text: `before ${form} after ${form}`, code: 1 })), nearby: "unchanged" };
    const redact = createConfiguredSecretRedactor(["fixture", secret]);

    assert.deepEqual(redact(input), {
      logs: forms.map(() => ({ text: `before ${CONFIGURED_SECRET_MARKER} after ${CONFIGURED_SECRET_MARKER}`, code: 1 })),
      nearby: "unchanged",
    });
  }), runs);
});

test("diff parsers agree on added lines and reject counts that exceed a hunk", () => {
  fc.assert(fc.property(lines, requiredLines, requiredLines, lines, fc.boolean(), (prefix, removed, added, suffix, crlf) => {
    const original = [...prefix, ...removed, ...suffix];
    const updated = [...prefix, ...added, ...suffix];
    const newline = crlf ? "\r\n" : "\n";
    const body = [
      ...prefix.map((text) => ` ${text}`),
      ...removed.map((text) => `-${text}`),
      ...added.map((text) => `+${text}`),
      ...suffix.map((text) => ` ${text}`),
      "",
    ].join(newline);
    const fileHeaders = ["--- a/sample.txt", "+++ b/sample.txt", ""].join(newline);
    const patch = `@@ -1,${original.length} +1,${updated.length} @@${newline}${body}`;

    const [file] = parseUnifiedDiff(fileHeaders + patch);
    assert.equal(applyFilePatch(original.join("\n") + "\n", file!), updated.join("\n") + "\n");
    assert.deepEqual(parsePatch(patch).filter(({ kind }) => kind === "+"),
      added.map((text, index) => ({ kind: "+", line: prefix.length + index + 1, text })));

    const invalid = `@@ -1,${original.length + 1} +1,${updated.length} @@${newline}${body.slice(0, -newline.length)}`;
    assert.throws(() => parsePatch(invalid), /incomplete diff hunk/);
    assert.throws(() => parseUnifiedDiff(fileHeaders + invalid), DiffError);
  }), runs);
});

const login = fc.stringMatching(/^[a-z](?:[a-z0-9-]{0,11}[a-z0-9])?$/);

test("mention defanging preserves email addresses and is idempotent", () => {
  fc.assert(fc.property(login, login, login, fc.constantFrom(" ", "\n", "(", "[", "—"),
    (person, organisation, team, separator) => {
      const email = `${person}@example.test`;
      const input = `@${person}${separator}@${organisation}/${team} ${email}`;
      const escaped = defang(input);

      assert.equal(escaped, `@\u200B${person}${separator}@\u200B${organisation}/${team} ${email}`);
      assert.equal(defang(escaped), escaped);
    }), runs);
});
