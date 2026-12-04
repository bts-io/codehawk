import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const at = (path: string) => new URL(`../${path}`, import.meta.url);
const read = (path: string) => { try { return readFileSync(at(path), "utf8"); } catch { return ""; } };

const WORKER_URL = "https://token.codehawk.app";
const APP_TOKEN_PIN = "64ab729a6294000f5aa4a4bc0b73d1f32bc45510";
const SETUP_NODE_PIN = "949feb2413d6458794dcd2491c4babbbce0c15c1";
const KEY_EXPR = "${{ secrets.CODEHAWK_PRIVATE_KEY }}";
const HAS_KEY_LINE = "HAS_APP_KEY: ${{ secrets.CODEHAWK_PRIVATE_KEY != '' }}";

const workflows: Record<string, string> = Object.fromEntries(
  ["pr-scan", "pr-review", "weekly-review", "fix-request", "settings-command"].map((name) => [name, read(`.github/workflows/${name}.yml`)]));
const tokenAction = read("actions/token/action.yml");

/** Every job of a workflow by key, each as its text. */
function jobs(text: string) {
  const start = text.indexOf("\njobs:\n");
  assert.ok(start >= 0, "jobs block");
  const body = text.slice(start + 7);
  const keys = [...body.matchAll(/^  ([\w-]+):\n/gm)];
  return Object.fromEntries(keys.map((match, i) => [match[1]!, body.slice(match.index!, keys[i + 1]?.index ?? body.length)]));
}

/** The steps of a job or action, each as its text starting at "- ". */
function steps(text: string, indent = 6) {
  const pad = " ".repeat(indent);
  return text.split(new RegExp(`\\n(?=${pad}- )`)).slice(1).map((step) => `${step.replace(/^\s+/, "").replace(/\n*$/, "")}\n`);
}

/** The job-level permissions block lines, or [] when the job has none. */
function jobPermissions(job: string) {
  const match = /\n    permissions:(?: \{\})?\n((?:      [^\n]+\n)*)/.exec(job);
  if (!match) return [];
  return match[1]!.trim() ? match[1]!.trim().split("\n").map((line) => line.trim()) : [];
}

// The App token slice each job requests today, in the Worker's key spelling and in this key order.
const SLICES: Record<string, Record<string, Record<string, string>>> = {
  "pr-scan": { "line-scan-report": { contents: "read", pull_requests: "write" }, "osv-report": { pull_requests: "write" } },
  "pr-review": {
    review: { contents: "read", pull_requests: "write", issues: "read" },
    reply: { contents: "read", pull_requests: "write", issues: "read" },
  },
  "weekly-review": { review: { contents: "read", issues: "write" } },
  "fix-request": { publish: { contents: "write", pull_requests: "write", issues: "write" } },
  "settings-command": { apply: { contents: "write", pull_requests: "write", issues: "write" } },
};
const NO_TOKEN_JOBS: Record<string, string[]> = { "fix-request": ["resolve", "fix"] };
const TOKEN_STEP_ID: Record<string, string> = { "weekly-review": "bot" };
const ALLOWED: Record<string, string[]> = {
  contents: ["read", "write"], pull_requests: ["read", "write"], issues: ["read", "write"],
  deployments: ["read"], actions: ["read"], checks: ["read"], metadata: ["read"],
};

function tokenStep(workflow: string, job: string) {
  const found = steps(jobs(workflows[workflow]!)[job]!).filter((step) => /uses: bts-io\/codehawk\/actions\/token@/.test(step));
  assert.equal(found.length, 1, `${workflow} ${job} has one token step`);
  return found[0]!;
}

test("the token action declares the exact inputs, outputs and defaults", () => {
  assert.ok(tokenAction, "actions/token/action.yml exists");
  assert.match(tokenAction, /^name: Code Hawk token\n/);
  assert.match(tokenAction, /\n  permissions:\n    description: [^\n]+\n    required: true\n/);
  assert.match(tokenAction, new RegExp(`\\n  worker-url:\\n    description: [^\\n]+\\n    required: false\\n    default: ${WORKER_URL.replace(/\./g, "\\.")}\\n`));
  assert.match(tokenAction, /\n  app-id:\n    description: [^\n]+\n    required: false\n    default: ""\n/);
  assert.match(tokenAction, /\n  private-key:\n    description: [^\n]+\n    required: false\n    default: ""\n/);
  assert.match(tokenAction, /\n  app-slug:\n    description: [^\n]+\n    required: false\n    default: ""\n/);
  for (const [name, value] of [
    ["token", "${{ steps.worker.outputs.token || steps.app.outputs.token }}"],
    ["app-slug", "${{ steps.worker.outputs.app-slug || steps.app.outputs.app-slug }}"],
    ["source", "${{ steps.worker.outputs.source }}"],
    ["expires-at", "${{ steps.worker.outputs.expires-at }}"],
  ]) {
    assert.ok(tokenAction.includes(`\n  ${name}:\n    description: `), `output ${name}`);
    assert.ok(tokenAction.includes(`\n    value: ${value}\n`), `output ${name} value`);
  }
  assert.match(tokenAction, /\nruns:\n  using: composite\n/);
});

test("the token action sets up Node, runs the committed bundle without the key, and mints with the key only on the App key path", () => {
  const list = steps(tokenAction, 4);
  assert.equal(list.length, 3);
  assert.match(list[0]!, new RegExp(`uses: actions/setup-node@${SETUP_NODE_PIN} # v7\\n\\s+with:\\n\\s+node-version: 24`));
  const worker = list[1]!;
  assert.match(worker, /\n      id: worker\n/);
  assert.match(worker, /\n      shell: bash\n/);
  for (const line of [
    "CODEHAWK_TOKEN_PERMISSIONS: ${{ inputs.permissions }}",
    "CODEHAWK_WORKER_URL: ${{ inputs.worker-url }}",
    "CODEHAWK_APP_ID: ${{ inputs.app-id }}",
    "CODEHAWK_HAS_APP_KEY: ${{ inputs.private-key != '' }}",
    "CODEHAWK_APP_SLUG: ${{ inputs.app-slug }}",
  ]) assert.ok(worker.includes(`\n        ${line}\n`), line);
  assert.doesNotMatch(worker, /inputs\.private-key \}\}/, "the key value never reaches the bundle");
  assert.match(worker, /\n      run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/packages\/action\/dist\/token\.mjs"\n$/);
  const app = list[2]!;
  assert.match(app, /\n      id: app\n/);
  assert.match(app, /\n      if: steps\.worker\.outputs\.source == 'app-key'\n/);
  assert.match(app, new RegExp(`uses: actions/create-github-app-token@${APP_TOKEN_PIN} # v3\\.3\\.0\\n`));
  assert.ok(app.includes("\n        app-id: ${{ inputs.app-id }}\n"));
  assert.ok(app.includes("\n        private-key: ${{ inputs.private-key }}\n"));
  for (const [input, key] of [["contents", "contents"], ["pull-requests", "pull_requests"], ["issues", "issues"], ["deployments", "deployments"],
    ]) {
    assert.ok(app.includes(`\n        permission-${input}: \${{ fromJSON(inputs.permissions).${key} }}\n`), input);
  }
  assert.doesNotMatch(app, /owner:|repositories:|permission-workflows/);
  assert.equal([...tokenAction.matchAll(/inputs\.private-key/g)].length, 2, "the key appears only in the presence check and the App key step");
  assert.ok(existsSync(at("packages/action/dist/token.mjs")), "the token bundle is committed");
  assert.ok(existsSync(at("packages/action/src/entries/token.ts")), "the token entry exists");
});

test("every token-minting job uses the token action with its current permission slice", () => {
  for (const [workflow, slices] of Object.entries(SLICES)) {
    for (const [job, slice] of Object.entries(slices)) {
      for (const [key, level] of Object.entries(slice)) assert.ok(ALLOWED[key]?.includes(level), `${workflow} ${job} ${key}`);
      const step = tokenStep(workflow, job);
      assert.match(step, /uses: bts-io\/codehawk\/actions\/token@[0-9a-f]{40} # bot code\n/, `${workflow} ${job} pin`);
      assert.ok(step.includes(`\n        id: ${TOKEN_STEP_ID[workflow] ?? "app-token"}\n`), `${workflow} ${job} id`);
      assert.ok(step.includes(`\n          permissions: '${JSON.stringify(slice)}'\n`), `${workflow} ${job} slice`);
      assert.ok(step.includes("\n          worker-url: ${{ inputs.token_worker_url }}\n"), `${workflow} ${job} worker-url`);
      assert.ok(step.includes("\n          app-id: ${{ inputs.app_id }}\n"), `${workflow} ${job} app-id`);
      assert.ok(step.includes(`\n          private-key: ${KEY_EXPR}\n`), `${workflow} ${job} private-key`);
    }
  }
});

test("id-token: write is granted only to jobs that request a token, never at workflow level", () => {
  for (const [workflow, text] of Object.entries(workflows)) {
    const top = text.slice(0, text.indexOf("\njobs:\n"));
    assert.doesNotMatch(top, /id-token/, `${workflow} top-level permissions`);
    for (const [job, body] of Object.entries(jobs(text))) {
      const wantsToken = Object.hasOwn(SLICES[workflow] ?? {}, job);
      const perms = jobPermissions(body);
      assert.equal(perms.includes("id-token: write"), wantsToken, `${workflow} ${job}: ${perms.join(", ")}`);
      assert.equal(/actions\/token@/.test(body), wantsToken, `${workflow} ${job} token step`);
    }
  }
  for (const [workflow, names] of Object.entries(NO_TOKEN_JOBS)) {
    for (const name of names) assert.ok(jobs(workflows[workflow]!)[name], `${workflow} ${name} exists`);
  }
});

test("job permissions for the caller token are unchanged apart from id-token", () => {
  const expected: Record<string, Record<string, string[]>> = {
    "pr-scan": { "line-scan": ["contents: read"], "line-scan-report": ["id-token: write"], osv: ["contents: read"], "osv-report": ["id-token: write"] },
    "pr-review": { review: ["contents: read", "id-token: write"], reply: ["contents: read", "pull-requests: read", "id-token: write"] },
    "weekly-review": { review: ["contents: read", "issues: read", "id-token: write"] },
    "fix-request": {
      resolve: ["contents: read", "pull-requests: read", "issues: read", "checks: read", "actions: read"],
      fix: ["contents: read"],
      publish: ["id-token: write"],
    },
    "settings-command": { apply: ["id-token: write"] },
  };
  for (const [workflow, list] of Object.entries(expected)) {
    for (const [job, perms] of Object.entries(list)) assert.deepEqual(jobPermissions(jobs(workflows[workflow]!)[job]!), perms, `${workflow} ${job}`);
  }
});

test("no workflow mints directly from a private key on the hosted path", () => {
  for (const [workflow, text] of Object.entries(workflows)) {
    for (const [job, body] of Object.entries(jobs(text))) {
      for (const step of steps(body)) {
        if (/actions\/token@/.test(step)) continue;
        if (/create-github-app-token/.test(step) || /PRIVATE_KEY/.test(step)) {
          const keyOnly = /\n        if: [^\n]*steps\.app-token\.outputs\.source == 'app-key'/.test(step);
          const presence = step.split("\n").filter((line) => /PRIVATE_KEY/.test(line)).every((line) => line.trim() === HAS_KEY_LINE);
          assert.ok(keyOnly || presence, `${workflow} ${job}: ${step.split("\n")[0]}`);
        }
      }
    }
    assert.doesNotMatch(text, /(?<![A-Z_])APP_KEY: \$\{\{ secrets\./, `${workflow} never copies the key into env`);
  }
  const direct = Object.entries(workflows).flatMap(([workflow, text]) =>
    [...text.matchAll(/create-github-app-token/g)].map(() => workflow));
  assert.deepEqual(direct, ["pr-review"], "only the related repository step mints directly");
});

test("every workflow takes token_worker_url and keeps app_id and the key as the self-hosted opt-in", () => {
  for (const [workflow, text] of Object.entries(workflows)) {
    assert.match(text, /\n      token_worker_url:\n        description: [^\n]+\n        type: string\n        required: false\n        default: ""\n/, workflow);
    assert.match(text, /\n      app_id:\n        description: "Your own App's ID, used only with CODEHAWK_PRIVATE_KEY\. Leave empty for the hosted CodeHawk App\."\n        type: string\n        required: false\n        default: ""\n/, workflow);
    assert.match(text, /\n      CODEHAWK_PRIVATE_KEY:\n        required: false\n/, workflow);
  }
});

// Keep the legacy title, with the consent route replacing the hosted-path notice.
test("related repository context is minted only on the App key path, with a notice on the hosted path", () => {
  const review = jobs(workflows["pr-review"]!).review!;
  const list = steps(review);
  const hosted = list.find((step) => step.startsWith("- name: Request related repository token\n"));
  assert.ok(hosted);
  assert.match(hosted, /steps\.app-token\.outputs\.source == 'worker'/);
  assert.match(hosted, /uses: bts-io\/codehawk\/actions\/related-token@/);
  assert.doesNotMatch(review, /Note the hosted related repository limit|related_repositories needs your own App key/);
});

test("related repository context is minted with the App key or requested from the Worker", () => {
  const review = jobs(workflows["pr-review"]!).review!;
  const list = steps(review);
  const find = (name: string) => list.find((step) => step.startsWith(`- name: ${name}\n`)) ?? "";
  const token = list.findIndex((step) => /actions\/token@/.test(step));
  const mint = find("Mint related repository token");
  assert.match(mint, /\n        if: steps\.ready\.outputs\.enabled == 'true' && steps\.related-context\.outputs\.enabled == 'true' && steps\.app-token\.outputs\.source == 'app-key'\n/);
  assert.match(mint, new RegExp(`uses: actions/create-github-app-token@${APP_TOKEN_PIN} # v3\\.3\\.0`));
  assert.ok(mint.includes(`\n          private-key: ${KEY_EXPR}\n`));
  assert.match(mint, /\n          owner: \$\{\{ github\.repository_owner \}\}\n          repositories: \$\{\{ steps\.related-context\.outputs\.names \}\}\n          permission-contents: read\n/);
  assert.ok(token >= 0 && token < list.indexOf(mint), "the source is known before the related steps");
  assert.ok(review.includes("related-github-token: ${{ steps.related-token.outputs.token || steps.related-hosted.outputs.token }}"));
});

/** The run script of a named step of a job, unindented. */
function script(job: string, name: string) {
  const step = steps(job).find((s) => s.startsWith(`- name: ${name}\n`));
  assert.ok(step, name);
  const body = step!.slice(step!.indexOf("        run: |\n") + "        run: |\n".length);
  return body.split("\n").map((line) => line.slice(10)).join("\n");
}

async function runScript(source: string, env: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "token-ready-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output");
  await writeFile(output, "");
  const stdout = execFileSync("bash", ["-e", "-c", source], { env: { ...env, GITHUB_OUTPUT: output }, encoding: "utf8" });
  return { stdout: stdout.trim(), output: readFileSync(output, "utf8") };
}

test("PR scan posts when the job can get a token by OIDC or by key, and keeps the local fallback for forks and Dependabot", async () => {
  for (const job of ["line-scan-report", "osv-report"]) {
    const source = script(jobs(workflows["pr-scan"]!)[job]!, "Check scan posting credentials");
    assert.doesNotMatch(source, /\$\{\{/);
    const base = { IS_FORK: "false", IS_DEPENDABOT: "false", ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test", HAS_APP_KEY: "false" };
    for (const [overrides, enabled] of [
      [{}, true], [{ ACTIONS_ID_TOKEN_REQUEST_URL: "", HAS_APP_KEY: "true" }, true], [{ ACTIONS_ID_TOKEN_REQUEST_URL: "" }, false],
      [{ IS_FORK: "true" }, false], [{ IS_DEPENDABOT: "true" }, false], [{ IS_FORK: "true", HAS_APP_KEY: "true" }, false],
    ] as const) {
      const result = await runScript(source, { ...base, ...overrides });
      assert.equal(result.output, enabled ? "enabled=true\n" : "", `${job} ${JSON.stringify(overrides)}`);
    }
    const step = steps(jobs(workflows["pr-scan"]!)[job]!).find((s) => s.startsWith("- name: Check scan posting credentials\n"))!;
    assert.ok(step.includes(`\n          ${HAS_KEY_LINE}\n`), job);
    assert.doesNotMatch(step, /APP_ID/);
  }
});

test("scanner containers never receive the job's OIDC request variables", () => {
  for (const line of workflows["pr-scan"]!.split("\n").filter((l) => /docker run|args=\(/.test(l))) {
    assert.doesNotMatch(line, /ACTIONS_ID_TOKEN|--env-file|-e ACTIONS/, line);
  }
});

test("PR review and reply readiness need inference and a token route, and skip forks as before", async () => {
  const review = script(jobs(workflows["pr-review"]!).review!, "Check review credentials");
  assert.doesNotMatch(review, /\$\{\{|APP_ID/);
  const base = { IS_FORK: "false", ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test", HAS_APP_KEY: "false" };
  for (const [overrides, enabled, message] of [
    [{}, true, ""],
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: "", HAS_APP_KEY: "true" }, true, ""],
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: "" }, false, "pr-review: skipped, no OIDC token or App key is available"],
    [{ IS_FORK: "true" }, false, "pr-review: skipped fork PR, secrets are unavailable"],
  ] as const) {
    const result = await runScript(review, { ...base, ...overrides });
    assert.equal(result.output, enabled ? "enabled=true\n" : "", JSON.stringify(overrides));
    assert.equal(result.stdout, message, JSON.stringify(overrides));
  }
  const reply = script(jobs(workflows["pr-review"]!).reply!, "Check reply credentials");
  assert.doesNotMatch(reply, /\$\{\{|APP_ID/);
  const replyBase = { EVENT_NAME: "pull_request_review_comment", REVIEW_COMMENT_FORK: "false", ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test", HAS_APP_KEY: "false" };
  for (const [overrides, enabled, message] of [
    [{}, true, ""],
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: "" }, false, "pr-reply: skipped, no OIDC token or App key is available"],
    [{ REVIEW_COMMENT_FORK: "true" }, false, "pr-reply: skipped fork PR, secrets are unavailable"],
  ] as const) {
    const result = await runScript(reply, { ...replyBase, ...overrides });
    assert.equal(result.output, enabled ? "enabled=true\n" : "", JSON.stringify(overrides));
    assert.equal(result.stdout, message, JSON.stringify(overrides));
  }
  for (const job of ["review", "reply"]) {
    assert.ok(jobs(workflows["pr-review"]!)[job]!.includes(`\n          ${HAS_KEY_LINE}\n`), job);
  }
});

test("fix publish checks for a token route and skips cleanly without one", async () => {
  const publish = jobs(workflows["fix-request"]!).publish!;
  const source = script(publish, "Check token access");
  assert.doesNotMatch(source, /\$\{\{/);
  for (const [overrides, present] of [
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test", HAS_APP_KEY: "false" }, true],
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: "", HAS_APP_KEY: "true" }, true],
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: "", HAS_APP_KEY: "false" }, false],
  ] as const) {
    const result = await runScript(source, overrides);
    assert.equal(result.output, `present=${present}\n`, JSON.stringify(overrides));
  }
  const list = steps(publish);
  assert.match(list.find((s) => s.startsWith("- name: Check token access\n"))!, /\n        id: key\n/);
  const report = list.find((s) => s.startsWith("- name: Report the missing token\n"));
  assert.ok(report, "report step");
  assert.match(report!, /\n        if: steps\.key\.outputs\.present != 'true'\n/);
  assert.ok(report!.includes('echo "fix-request: no Code Hawk token is available here, no reply is possible"'));
  assert.match(report!, /exit 0/);
  assert.match(tokenStep("fix-request", "publish"), /\n        if: steps\.key\.outputs\.present == 'true'\n/);
  assert.ok(publish.includes("app-bot-login: ${{ steps.app-token.outputs.app-slug }}[bot]"));
});

test("hosted review and reply readiness accept settings-only configuration with no App ID or key", async () => {
  const base = { IS_FORK: "false", REVIEW_COMMENT_FORK: "false", EVENT_NAME: "pull_request_review_comment", HAS_APP_KEY: "false", ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test" };
  for (const [job, step] of [["review", "Check review credentials"], ["reply", "Check reply credentials"]]) {
    const source = script(jobs(workflows["pr-review"]!)[job!]!, step!);
    const result = await runScript(source, base);
    assert.equal(result.output, "enabled=true\n");
    assert.equal(result.stdout, "");
  }
});

test("weekly review mints no token on dry runs and falls back to the caller token", () => {
  const step = tokenStep("weekly-review", "review");
  assert.ok(step.includes("\n        if: ${{ !inputs.dry_run }}\n"));
  assert.ok(workflows["weekly-review"]!.includes("github-token: ${{ steps.bot.outputs.token || github.token }}"));
});

test("token outputs keep their consumers: tokens and bot logins come from the same step ids as before", () => {
  const review = workflows["pr-review"]!;
  assert.equal([...review.matchAll(/github-token: \$\{\{ steps\.app-token\.outputs\.token \}\}/g)].length, 2);
  assert.equal([...review.matchAll(/bot-login: \$\{\{ steps\.app-token\.outputs\.app-slug \}\}\[bot\]/g)].length, 2);
  const scan = workflows["pr-scan"]!;
  assert.ok(scan.includes("REVIEWDOG_GITHUB_API_TOKEN: ${{ steps.app-token.outputs.token }}"));
  assert.ok(scan.includes("GH_TOKEN: ${{ steps.app-token.outputs.token }}"));
  assert.ok(scan.includes("BOT_LOGIN: ${{ steps.app-token.outputs.app-slug }}[bot]"));
});

test("the docs describe the Worker path as current and the caller examples grant id-token without a key", () => {
  const worker = read("docs/token-worker.md");
  assert.match(worker, /actions\/token/);
  assert.match(worker, /## Use it from a workflow/);
  for (const phrase of ["oidc_unavailable", "app_id_required", "worker_unreachable", "invalid_response", "unexpected_response", "Retry-After"]) assert.ok(worker.includes(phrase), phrase);
  const app = read("docs/github-app.md");
  const perms = read("docs/permissions.md");
  assert.doesNotMatch(app, /currently use `actions\/create-github-app-token`/);
  assert.doesNotMatch(perms, /not yet wired|currently mint their tokens directly/);
  assert.match(perms, /id-token: write/);
  assert.match(app, /## Self-hosted App[\s\S]*CODEHAWK_PRIVATE_KEY[\s\S]*app_id/);
  assert.match(read("docs/reviews-and-replies.md"), /related_repositories[\s\S]*own App key/);
  for (const path of ["docs/repository-setup.md", "docs/reviews-and-replies.md", "docs/weekly-review.md", "docs/fix-requests.md"]) {
    const blocks = [...read(path).matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((b) => /uses: bts-io\/codehawk\/\.github\/workflows\//.test(b));
    assert.ok(blocks.length > 0, `${path} has a caller example`);
    for (const block of blocks) {
      assert.match(block, /id-token: write/, path);
      assert.doesNotMatch(block, /CODEHAWK_PRIVATE_KEY|app_id:/, path);
    }
  }
  for (const path of ["docs/fix-issues.md", "docs/browser-flows.md"]) {
    const text = read(path);
    assert.doesNotMatch(text, /create-github-app-token/, path);
    assert.match(text, /uses: bts-io\/codehawk\/\.github\/workflows\/(fix-issues|browser-flows)\.yml@<release sha>/, path);
    assert.match(text, /id-token: write/, path);
  }
  assert.match(read("docs/pinning-and-development.md"), /seven bundles/);
  assert.match(read("docs/pinning-and-development.md"), /id-token: write/);
});
