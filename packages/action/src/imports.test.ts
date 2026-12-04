import { test } from "vitest";
import assert from "node:assert/strict";
import { importSpecifiers, localImports, parseJsonc } from "./imports.ts";
import { confirmFiles } from "./weekly.ts";
import { fakeGit } from "./fixtures/fake-git.ts";

const sha = "c".repeat(40);

const files = {
  "apps/web/tsconfig.json": '{\n  // comment\n  "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] }, },\n}\n',
  "apps/web/src/lib/auth/session.ts": [
    'import { db } from "@/lib/db";',
    'import type { Role } from \x22./roles.js\x22;',
    'export { check } from \x22../guard\x22;',
    'import { z } from "zod";',
    'const later = await import("@/lib/missing");',
    "export const ok = 1;",
    "",
  ].join("\n"),
  "apps/web/src/lib/db/index.ts": "export const db = {};\n",
  "apps/web/src/lib/auth/roles.ts": "export type Role = 'owner';\n",
  "apps/web/src/lib/guard.tsx": "export const check = () => true;\n",
  "apps/web/src/lib/big.ts": `import { db } from "@/lib/db";\n${"x\n".repeat(4000)}`,
};
const git = fakeGit(files);
const show = (s: string, p: string) => git.show(s, p);

test("import specifiers cover static, type, re-export, dynamic and require forms", () => {
  assert.deepEqual(importSpecifiers(files["apps/web/src/lib/auth/session.ts"]).sort(),
    ["../guard", "./roles.js", "@/lib/db", "@/lib/missing", "zod"]);
  assert.deepEqual(importSpecifiers('const a = require("./a");'), ["./a"]);
});

test("tsconfig files with comments and trailing commas are read", () => {
  assert.deepEqual(parseJsonc(files["apps/web/tsconfig.json"]).compilerOptions.paths, { "@/*": ["./src/*"] });
  assert.equal(parseJsonc('{"url": "https://x//y"}').url, "https://x//y");
});

test("local imports resolve tsconfig aliases, relative paths, .js to .ts, extensions and index files, never packages", () => {
  assert.deepEqual(localImports("apps/web/src/lib/auth/session.ts", files["apps/web/src/lib/auth/session.ts"], { show, sha }), [
    "apps/web/src/lib/db/index.ts",
    "apps/web/src/lib/auth/roles.ts",
    "apps/web/src/lib/guard.tsx",
  ]);
  const plain = { "src/a.ts": 'import { b } from "~/b";\n', "lib/b.ts": "export const b = 1;\n" };
  const g = fakeGit(plain);
  assert.deepEqual(localImports("src/a.ts", plain["src/a.ts"], { show: (s: string, p: string) => g.show(s, p)!, sha }), []);
  assert.deepEqual(localImports("src/a.ts", plain["src/a.ts"], { show: (s: string, p: string) => g.show(s, p)!, sha, configured: { "~/": "lib" } }), ["lib/b.ts"]);
  assert.deepEqual(localImports("notes.md", 'import x from \x22./a\x22', { show, sha }), []);
});

test("the checker reads the cited files and what they import directly, and the largest imports go first when over budget", () => {
  const roomy = confirmFiles({ git, sha, files: ["apps/web/src/lib/auth/session.ts", "apps/web/src/lib/ghost.ts"] });
  assert.equal(roomy.blocks.length, 4);
  assert.match(roomy.blocks[0]!, /^=== apps\/web\/src\/lib\/auth\/session\.ts/);
  assert.deepEqual(roomy.imported, ["apps/web/src/lib/db/index.ts", "apps/web/src/lib/auth/roles.ts", "apps/web/src/lib/guard.tsx"]);
  assert.deepEqual(roomy.missing, ["apps/web/src/lib/ghost.ts (not in the repository)"]);

  const both = ["apps/web/src/lib/big.ts", "apps/web/src/lib/auth/session.ts"];
  const all = confirmFiles({ git, sha, files: both });
  assert.equal(all.blocks.length, 5);
  const tight = confirmFiles({ git, sha, files: both, budgetTokens: 1000 });
  assert.deepEqual(tight.missing, ["apps/web/src/lib/big.ts (cited, too large for the budget)"]);
  assert.deepEqual(tight.imported, ["apps/web/src/lib/db/index.ts", "apps/web/src/lib/auth/roles.ts", "apps/web/src/lib/guard.tsx"]);
  const tiny = confirmFiles({ git, sha, files: ["apps/web/src/lib/auth/session.ts"], budgetTokens: 150 });
  assert.deepEqual(tiny.missing, ["apps/web/src/lib/auth/roles.ts (imported, too large for the budget)",
    "apps/web/src/lib/guard.tsx (imported, too large for the budget)"]);
  assert.deepEqual(tiny.imported, ["apps/web/src/lib/db/index.ts"]);
  assert.ok(tiny.blocks.join("").length <= 150 * 3);
});
