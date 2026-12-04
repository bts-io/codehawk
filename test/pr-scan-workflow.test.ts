import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const workflow = readFileSync(new URL("../.github/workflows/pr-scan.yml", import.meta.url), "utf8");
const weekly = readFileSync(new URL("../.github/workflows/weekly-review.yml", import.meta.url), "utf8");
const tokenAction = readFileSync(new URL("../actions/token/action.yml", import.meta.url), "utf8");
const review = readFileSync(new URL("../.github/workflows/pr-review.yml", import.meta.url), "utf8");

function step(name: string) {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, name);
  const end = workflow.indexOf("\n      - name:", start + 1);
  return workflow.slice(start, end === -1 ? undefined : end);
}

function script(name: string) {
  const block = step(name);
  return block.slice(block.indexOf("        run: |\n") + "        run: |\n".length)
    .split("\n").map((line) => line.slice(10)).join("\n");
}

test("all posting actions use the weekly App-token pin and the PR review matches the scan checkout pin", () => {
  const pin = /actions\/create-github-app-token@([0-9a-f]{40})/.exec(tokenAction)![1];
  assert.doesNotMatch(workflow, /create-github-app-token/);
  assert.ok(review.includes(`actions/create-github-app-token@${pin}`));
  const checkout = /actions\/checkout@([0-9a-f]{40})/.exec(workflow)![1];
  assert.ok(review.includes(`actions/checkout@${checkout}`));
  assert.match(step("Mint scan posting token"), /permissions: '{"contents":"read","pull_requests":"write"}'/);
  const osv = workflow.slice(workflow.indexOf("\n  osv:\n"));
  assert.match(osv, /permissions: '{"pull_requests":"write"}'/);
  assert.match(step("Mint scan posting token"), /if: steps\.posting\.outputs\.enabled == 'true'/);
  assert.match(step("Comment on scan findings"), /REVIEWDOG_GITHUB_API_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/);
  assert.match(step("Create or update the dependency summary comment"), /GH_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/);
  assert.match(step("Create or update the dependency summary comment"), /c\['user'\]\['login'\] == os\.environ\['BOT_LOGIN'\]/);
  assert.doesNotMatch(workflow, /REVIEWDOG_GITHUB_API_TOKEN: \$\{\{ github\.token \}\}|GH_TOKEN: \$\{\{ github\.token \}\}/);
});

test("posting credentials enable same-repo PRs and preserve fallback for forks, Dependabot and missing token route", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scan-credentials-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output");
  const defaults = { IS_FORK: "false", IS_DEPENDABOT: "false", ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test", HAS_APP_KEY: "false", GITHUB_OUTPUT: output };
  for (const [overrides, enabled] of [[{}, true], [{ IS_FORK: "true" }, false], [{ IS_DEPENDABOT: "true" }, false], [{ ACTIONS_ID_TOKEN_REQUEST_URL: "" }, false], [{ ACTIONS_ID_TOKEN_REQUEST_URL: "", HAS_APP_KEY: "true" }, true]]) {
    await writeFile(output, "");
    execFileSync("bash", ["-e", "-c", script("Check scan posting credentials")], { env: { ...defaults, ...(overrides as Record<string,string>) } });
    assert.equal(readFileSync(output, "utf8"), enabled ? "enabled=true\n" : "");
  }
  assert.match(step("Check scan posting credentials"), /github\.actor == 'dependabot\[bot\]' \|\| github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'/);
  assert.match(step("Show findings when the PR token cannot comment"), /if: steps\.posting\.outputs\.enabled != 'true'/);
});

test("posting credentials enable same-repo PRs and preserve fallback for forks, Dependabot and missing App settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scan-key-credentials-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output");
  const defaults = { IS_FORK: "false", IS_DEPENDABOT: "false", ACTIONS_ID_TOKEN_REQUEST_URL: "", HAS_APP_KEY: "true", GITHUB_OUTPUT: output };
  for (const [overrides, enabled] of [[{}, true], [{ IS_FORK: "true" }, false], [{ IS_DEPENDABOT: "true" }, false], [{ HAS_APP_KEY: "false" }, false]]) {
    await writeFile(output, "");
    execFileSync("bash", ["-e", "-c", script("Check scan posting credentials")], { env: { ...defaults, ...(overrides as Record<string, string>) } });
    assert.equal(readFileSync(output, "utf8"), enabled ? "enabled=true\n" : "");
  }
  assert.match(step("Show findings when the PR token cannot comment"), /if: steps\.posting\.outputs\.enabled != 'true'/);
});

test("gitleaks keeps all history findings in both posting and local output, other scanners keep added-line filtering", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scan-filter-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  for (const scanner of ["gitleaks", "semgrep", "zizmor"]) {
    await mkdir(join(directory, `pr-scan-${scanner}`));
    await writeFile(join(directory, `pr-scan-${scanner}`, "review.sarif"), "{}");
    for (const name of ["Comment on scan findings", "Show findings when the PR token cannot comment"]) {
      const mock = 'reviewdog() { printf "%s\\n" "$@"; }\n';
      const args = execFileSync("bash", ["-e", "-c", mock + script(name)], {
        env: { SCANNER: scanner, RUNNER_TEMP: directory, BASE_SHA: "base", HEAD_SHA: "head" }, encoding: "utf8",
      });
      assert.ok(args.split("\n").includes(`-filter-mode=${scanner === "gitleaks" ? "nofilter" : "added"}`));
    }
  }
  assert.match(workflow, /--log-opts="\$BASE_SHA\.\.\$HEAD_SHA" --redact=100/);
});

test("dry-run weekly review can read issue titles through the read-only workflow token", () => {
  assert.match(weekly, /permissions:\n  contents: read\n  issues: read/);
  assert.match(weekly, /github-token: \$\{\{ steps\.bot\.outputs\.token \|\| github\.token \}\}/);
});

test("the scan reads the App id and runner from inputs, not from variables of the called repository", () => {
  assert.doesNotMatch(workflow, /vars\./);
  assert.equal([...workflow.matchAll(/runs-on: \$\{\{ fromJSON\(inputs\.runs_on\) \}\}/g)].length, 4);
  assert.equal([...workflow.matchAll(/if: \$\{\{ github\.event_name == 'pull_request' && \(inputs\.review_drafts \|\| !github\.event\.pull_request\.draft\) \}\}/g)].length, 4);
});

test("drafts are scanned only when the caller asks for it", () => {
  assert.match(workflow, /      review_drafts:\n        description: [^\n]+\n        type: boolean\n        required: false\n        default: false\n/);
});

test("reviewdog is fetched with the checksum file name its releases publish", () => {
  // reviewdog releases name the file checksums.txt. A wrong name 404s and fails every line-scan report.
  assert.match(workflow, /"\$root\/checksums\.txt" -o checksums\.txt/);
  assert.doesNotMatch(workflow, /reviewdog_[0-9.]+_checksums\.txt/);
});

test("the scan report runs reviewdog from an empty root without checking out pull request code", () => {
  const posts = [...workflow.matchAll(/reviewdog -f=sarif -name="\$SCANNER" -reporter=github-pr-review/g)].length;
  assert.equal(posts, 3);
  assert.equal([...workflow.matchAll(/mkdir -p "\$root\/\.git"\n          cd "\$root"/g)].length, posts);
});
