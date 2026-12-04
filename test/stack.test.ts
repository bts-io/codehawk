// Guard tests for issue #23 (TypeScript, Zod, Bun bundling, Vitest, Bun workspace).
// Written for node:test so they run before Vitest exists. Build part 1 converts this file to test/stack.test.ts
// under Vitest with the same test titles and the same assertions.
import { test } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const at = (...parts: string[]) => join(root, ...parts);
const read = (path: string) => readFileSync(at(path), "utf8");
const json = (path: string) => JSON.parse(read(path));
const walk = (dir: string): string[] => {
  if (!existsSync(at(dir))) return [];
  return readdirSync(at(dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    return statSync(at(path)).isDirectory() ? walk(path) : [path];
  });
};

const BUN = "1.4.2";
const ENTRIES = ["fix-issues", "fix-request", "flows", "flows-browser-worker", "pr-review", "weekly", "token", "settings-command"];
const RUNTIME = { zod: "4.6.5" };
const DEV = { "@biomejs/biome": "2.5.14", "@types/node": "24.19.2", "@vitest/coverage-v8": "4.1.11", "fast-check": "4.11.0", typescript: "5.9.3", vitest: "4.1.11" };
const SCRIPTS = {
  typecheck: "tsc -p packages/shared/tsconfig.json && tsc -p packages/action/tsconfig.json && tsc -p tsconfig.json && tsc -p packages/worker/tsconfig.json",
  lint: "biome lint .",
  test: "vitest run",
  build: "bun packages/action/scripts/build.ts",
  "check:dist": "bun packages/action/scripts/build.ts --check",
  verify: "bun run lint && bun run typecheck && bun run test && bun run check:dist",
};
const MODULES = ["area-rules", "commands", "child-env", "child-sandbox", "config", "file-findings", "findings", "fix-diff", "fix-issues", "fix-request",
  "flows-browser", "flows-browser-worker", "flows-comment", "flows-diagnosis", "flows", "flows-run", "flows-s3", "flows-setup", "flows-spec",
  "gateway", "github", "imports", "inference-config", "inference", "pr-context", "pr-diff", "prices", "pr-reply", "pr-review-api", "pr-review",
  "pr-review-prompt", "pr-summary", "related-context", "review-memory", "title-history", "token", "unified-diff", "weekly-context", "weekly",
  "weekly-prompts", "weekly-summary"];

test("the repository is a Bun workspace with action, shared and worker packages", () => {
  const pkg = json("package.json");
  assert.equal(pkg.name, "codehawk");
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.workspaces, ["packages/*"]);
  assert.equal(pkg.packageManager, `bun@${BUN}`);
  assert.deepEqual(pkg.engines, { node: ">=24" });
  for (const name of ["action", "shared", ...(existsSync(at("packages/worker/package.json")) ? ["worker"] : [])]) {
    const inner = json(`packages/${name}/package.json`);
    assert.equal(inner.name, `@codehawk/${name}`);
    assert.equal(inner.private, true);
    assert.equal(inner.type, "module");
  }
  assert.ok(existsSync(at("bun.lock")), "the root lockfile is committed");
  assert.ok(!existsSync(at("src")), "the bot moved out of the root src/ folder");
  assert.ok(existsSync(at("site/package.json")) && existsSync(at("site/bun.lock")), "site/ stays a separate package at the root");
  assert.ok(existsSync(at("docs/README.md")), "docs/ stays at the root");
});

test("no plain JavaScript remains in the bot, shared or repository test sources", () => {
  const files = [...walk("packages/action/src"), ...walk("packages/shared/src"), ...walk("packages/action/scripts"), ...walk("test")];
  assert.ok(files.length > 0);
  const plain = files.filter((path: string) => !/\.(ts|json)$/.test(path));
  assert.deepEqual(plain, []);
  const nodeTest = files.filter((path: string) => path.endsWith(".ts") && /from \x22node:test\x22/.test(read(path)));
  assert.deepEqual(nodeTest, [], "every test runs under Vitest");
  assert.ok(existsSync(at("vitest.config.ts")));
});

test("every bot module has its TypeScript counterpart and one thin entry per action command", () => {
  const missing = MODULES.filter((name) => !existsSync(at(`packages/action/src/${name}.ts`)));
  assert.deepEqual(missing, []);
  assert.deepEqual(readdirSync(at("packages/action/src/entries")).sort(), ENTRIES.map((name) => `${name}.ts`).sort());
  const guarded = walk("packages/action/src").filter((path: string) => !path.includes("/entries/") && /pathToFileURL\(process\.argv\[1\]/.test(read(path)));
  assert.deepEqual(guarded, [], "main guards live only in src/entries, so a bundle never starts a second command");
});

test("every existing test case still exists after the move", () => {
  const manifest = json("test/fixtures/stack-test-titles.json") as Record<string, string[]>;
  const lost = [];
  for (const [old, titles] of Object.entries(manifest)) {
    const now = old.startsWith("src/") ? `packages/action/src/${old.slice(4).replace(/\.mjs$/, ".ts")}` : old.replace(/\.mjs$/, ".ts");
    const text = existsSync(at(now)) ? read(now) : "";
    const counts = new Map();
    for (const title of titles) counts.set(title, (counts.get(title) ?? 0) + 1);
    for (const [title, count] of counts) {
      const found = text.split(`test(${JSON.stringify(title)}`).length - 1;
      if (found < count) lost.push(`${now}: ${title}`);
    }
  }
  assert.deepEqual(lost, []);
});

test("TypeScript runs with the decided strict flags in every project", () => {
  const base = json("tsconfig.base.json").compilerOptions;
  for (const [key, value] of Object.entries({
    strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, erasableSyntaxOnly: true, verbatimModuleSyntax: true,
    allowImportingTsExtensions: true, noEmit: true, isolatedModules: true, skipLibCheck: true, target: "ES2023", module: "ESNext",
    moduleResolution: "bundler",
  })) assert.deepEqual(base[key], value, key);
  for (const [path, base] of [["tsconfig.json", "./tsconfig.base.json"], ["packages/action/tsconfig.json", "../../tsconfig.base.json"],
    ["packages/shared/tsconfig.json", "../../tsconfig.base.json"]]) {
    const project = json(path!);
    assert.equal(project.extends, base, path);
    for (const key of ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "noImplicitAny", "strictNullChecks"]) {
      assert.ok(!Object.hasOwn(project.compilerOptions ?? {}, key), `${path} must not override ${key}`);
    }
  }
});

test("the root scripts are the decided commands", () => {
  assert.deepEqual(json("package.json").scripts, SCRIPTS);
});

test("runtime dependencies are exactly the allowlist and every version is pinned", () => {
  const pkg = json("package.json");
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.devDependencies, DEV);
  const action = json("packages/action/package.json");
  assert.deepEqual(action.dependencies, { "@codehawk/shared": "workspace:*", ...RUNTIME });
  assert.deepEqual(action.devDependencies ?? {}, {});
  const shared = json("packages/shared/package.json");
  assert.deepEqual(shared.dependencies, RUNTIME);
  assert.deepEqual(shared.devDependencies ?? {}, {});
  if (existsSync(at("packages/worker/package.json"))) {
    const worker = json("packages/worker/package.json");
    if (worker.dependencies) {
      assert.deepEqual(Object.keys(worker.dependencies).sort(), ["hono", "wrangler", "zod"]);
      for (const version of Object.values(worker.dependencies)) assert.match(version as string, /^\d+\.\d+\.\d+$/);
    }
  }
  assert.match(read("bun.lock"), /"zod": \["zod@4\.6\.5"/);
});

test("every action step runs a committed dist entrypoint", () => {
  const actions = readdirSync(at("actions"));
  assert.ok(actions.length >= 5);
  for (const name of actions) {
    const text = read(`actions/${name}/action.yml`);
    assert.doesNotMatch(text, /\/src\//, name);
    const runs = [...text.matchAll(/^\s*run: (node .*)$/gm)].map((match) => match[1]);
    assert.ok(runs.length > 0, name);
    for (const run of runs) {
      const match = /^node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/packages\/action\/dist\/([a-z-]+)\.mjs"(?: (resolve|fix|publish))?$/.exec(run!);
      assert.ok(match, `${name}: ${run}`);
      assert.ok(ENTRIES.includes(match[1]!), `${name}: ${match[1]}`);
      assert.ok(existsSync(at(`packages/action/dist/${match[1]}.mjs`)), `${name}: dist/${match[1]}.mjs is committed`);
    }
  }
});

test("dist holds exactly one self-contained file per entry", () => {
  assert.deepEqual(readdirSync(at("packages/action/dist")).sort(), ENTRIES.map((name) => `${name}.mjs`).sort());
  for (const name of ENTRIES) {
    const text = read(`packages/action/dist/${name}.mjs`);
    const specifiers = [
      ...text.matchAll(/^\s*import\s[^;]*?from\s*"([^"]+)"/gm),
      ...text.matchAll(/^\s*import\s*"([^"]+)"/gm),
      ...text.matchAll(/\brequire\(\s*"([^"]+)"\s*\)/g),
    ].map((match) => match[1]);
    const outside = specifiers.filter((specifier) => !specifier!.startsWith("node:"));
    assert.deepEqual(outside, [], `${name}.mjs imports only node: builtins`);
  }
});

test("dist matches a fresh build byte for byte", () => {
  const out = mkdtempSync(join(tmpdir(), "codehawk-dist-"));
  try {
    const built = spawnSync("bun", ["packages/action/scripts/build.ts", "--outdir", out], { cwd: root, encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr || built.error?.message);
    const fresh = readdirSync(out).sort();
    assert.deepEqual(fresh, readdirSync(at("packages/action/dist")).sort());
    for (const name of fresh) {
      assert.ok(readFileSync(join(out, name)).equals(readFileSync(at(`packages/action/dist/${name}`))), `${name} differs from a fresh build`);
    }
    const checked = spawnSync("bun", ["packages/action/scripts/build.ts", "--check"], { cwd: root, encoding: "utf8" });
    assert.equal(checked.status, 0, checked.stderr);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the browser worker runs from dist inside its container", () => {
  const text = read("packages/action/src/flows-browser.ts");
  assert.match(text, /"\/codehawk\/dist\/flows-browser-worker\.mjs"/);
  assert.doesNotMatch(text, /\/src\/flows-browser-worker/);
});

test("CI installs from the lockfile, runs verify and fails on a stale dist", () => {
  const text = read(".forgejo/workflows/ci.yml");
  assert.match(text, /^on:\n  push:\n    branches: \[main, develop\]\n  pull_request:\n/m);
  assert.match(text, new RegExp(`bun-version: ${BUN.replace(/\./g, "\\.")}\\n`));
  assert.match(text, /- run: bun install --frozen-lockfile\n/);
  assert.match(text, /- run: bun run verify\n/);
  assert.equal([...text.matchAll(/- run: bun run verify\n/g)].length, 1);
  assert.match(text, /- run: bun packages\/action\/scripts\/public-guard\.ts\n/);
  assert.match(text, /^permissions:\n  contents: read\n/m);
  const actions = [...text.matchAll(/uses: (\S+)/g)];
  assert.ok(actions.length > 0);
  for (const action of actions) assert.match(action[1]!, /@[0-9a-f]{40}$/);
  assert.ok(!existsSync(at(".forgejo/workflows/verify.yml")));
  assert.match(SCRIPTS.verify, /check:dist/);
});

test("action pins point at a commit whose actions, bot code and dist equal HEAD", () => {
  const names = readdirSync(at(".github/workflows")).filter((name) => name.endsWith(".yml"));
  const found = names.flatMap((name) => [...read(`.github/workflows/${name}`).matchAll(/uses: bts-io\/codehawk\/actions\/[\w./-]+@(\S+)/g)].map((m) => m[1]));
  assert.ok(found.length > 0, "no Code Hawk action reference found");
  const pins = [...new Set(found)];
  assert.equal(pins.length, 1, pins.join(", "));
  assert.match(pins[0]!, /^[0-9a-f]{40}$/);
  const shallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: root, encoding: "utf8" }).trim() === "true";
  if (shallow) return;
  const paths = ["actions", "packages/action", "packages/shared", "package.json", "bun.lock"];
  const diff = spawnSync("git", ["diff", "--quiet", pins[0]!, "HEAD", "--", ...paths], { cwd: root });
  assert.equal(diff.status, 0, `${paths.join(", ")} changed after ${pins[0]}: move the action pins to the new commit`);
  assert.match(read("test/workflows.test.ts"), /"actions", "packages\/action", "packages\/shared", "package\.json", "bun\.lock"/);
});

test("docs describe the dist build and no longer point at src .mjs files", () => {
  const pinning = read("docs/pinning-and-development.md");
  assert.match(pinning, /packages\/action\/dist/);
  assert.match(pinning, /bun run build/);
  assert.match(pinning, /bun run verify/);
  const development = read("docs/development.md");
  assert.match(development, /packages\/action\/dist\/weekly\.mjs/);
  assert.match(development, /packages\/action\/dist\/flows\.mjs/);
  const stale = ["README.md", ...readdirSync(at("docs")).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)]
    .filter((path: string) => /(?:^|[\s"`/])src\/[a-z-]+\.mjs/.test(read(path)));
  assert.deepEqual(stale, []);
});

test("Zod backs the decided boundaries", () => {
  const schemas = {
    "packages/action/src/schemas/config.ts": ["CONFIG_FIELDS"],
    "packages/shared/src/settings-schema.ts": ["SettingsSchema"],
    "packages/action/src/schemas/answers.ts": ["SummaryAnswerSchema", "ReplyAnswerSchema", "ConfirmAnswerSchema", "FixAnswerSchema",
      "diagnosisAnswerSchema", "decisionEffectsSchema"],
    "packages/action/src/schemas/findings.ts": ["FindingSchema", "FindingsResponseSchema"],
    "packages/action/src/schemas/flows.ts": ["FlowsFileSchema", "FlowPlanResponseSchema", "FlowDiagnosisResponseSchema"],
    "packages/shared/src/github-events.ts": ["PullRequestEventSchema", "CommentEventSchema"],
    "packages/shared/src/problems.ts": ["problemsFrom"],
  };
  for (const [path, names] of Object.entries(schemas)) {
    const text = read(path);
    if (!path.endsWith("problems.ts")) assert.match(text, /^import \{ z \} from "zod";$/m, path);
    for (const name of names) assert.match(text, new RegExp(`^export (?:const|function) ${name}\\b`, "m"), `${path} exports ${name}`);
  }
  const users = {
    "packages/action/src/findings.ts": "./schemas/findings.ts",
    "packages/action/src/flows-spec.ts": "./schemas/flows.ts",
    "packages/action/src/config.ts": "./schemas/config.ts",
    "packages/action/src/settings.ts": "@codehawk/shared",
    "packages/action/src/pr-summary.ts": "./schemas/answers.ts",
    "packages/action/src/pr-reply.ts": "./schemas/answers.ts",
    "packages/action/src/weekly-prompts.ts": "./schemas/answers.ts",
    "packages/action/src/fix-issues.ts": "./schemas/answers.ts",
    "packages/action/src/flows-diagnosis.ts": "./schemas/answers.ts",
    "packages/action/src/review-memory.ts": "./schemas/answers.ts",
    "packages/action/src/pr-review.ts": "@codehawk/shared",
    "packages/action/src/fix-request.ts": "@codehawk/shared",
  };
  for (const [path, from] of Object.entries(users)) assert.match(read(path), new RegExp(`from "${from.replace(/[./]/g, "\\$&")}"`), path);
  assert.doesNotMatch(read("packages/action/src/config.ts"), /const CHECKS\b/, "the hand-written predicate table is gone");
});

test("tooling and source policies stay strict", () => {
  const biome = json("biome.json");
  assert.equal(biome.formatter.enabled, false);
  assert.equal(biome.linter.rules.suspicious.noExplicitAny, "error");
  assert.ok(biome.files.includes.includes("packages/action/scripts/**"));
  assert.ok(json("tsconfig.json").include.includes("packages/action/scripts/**/*.ts"));
  const vitest = read("vitest.config.ts");
  assert.match(vitest, /projects:/);
  assert.match(vitest, /pool: "forks"/);
  for (const path of [...walk("packages/action/src"), ...walk("packages/shared/src"), ...(existsSync(at("packages/worker/package.json")) ? walk("packages/worker/src") : [])].filter(p => p.endsWith(".ts"))) {
    const source = read(path);
    assert.doesNotMatch(source, /:\s*any\b|@ts-ignore|@ts-expect-error/, path);
    if (path.startsWith("packages/action/src/")) {
      for (const match of source.matchAll(/(?:from\s+|import\()"(\.[^"\n]+)"/g)) assert.match(match[1]!, /\.ts$/, path);
    }
  }
  for (const path of walk("packages/action/dist")) assert.doesNotMatch(read(path), /\/(?:home|tmp|runner)\//, path);
  const ci = read(".forgejo/workflows/ci.yml");
  assert.match(ci, /image: node:24-bookworm/);
  assert.match(ci, /uses: https:\/\/data\.forgejo\.org\/actions\/checkout@[a-f0-9]{40}\b/);
  for (const path of ["ci.yml", "mirror.yml"]) assert.match(read(`.forgejo/workflows/${path}`), /bun packages\/action\/scripts\/public-guard\.ts/);
  assert.doesNotMatch(read("docs/costs-and-caps.md"), /src\/[a-z-]+\.mjs/);
  assert.ok(read(".gitattributes").split("\n").includes("packages/action/dist/** linguist-generated=true"));
});
