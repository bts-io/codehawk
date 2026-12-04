// Contract 14 (hardening): repository side. Every test here fails until the build lands.
import { test } from "vitest";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const at = (path: string) => new URL(`../${path}`, import.meta.url);
const read = (path: string) => { try { return readFileSync(at(path), "utf8"); } catch { return ""; } };

const WORKER_URL = "https://token.codehawk.app";
const WORKFLOW_FILES = ["pr-review", "pr-scan", "weekly-review", "fix-request", "fix-issues", "browser-flows", "preview-flows"];

type Row = { workflow: string; job: string; events: readonly string[]; permissions: Record<string, string> };
async function table(): Promise<readonly Row[]> {
  const mod = await import("../packages/worker/src/workflows.ts") as { WORKFLOW_JOBS: readonly Row[] };
  return mod.WORKFLOW_JOBS;
}

/** The text of one job block: from `  <job>:` to the next two-space key or end of file. */
function jobBlock(yaml: string, job: string): string {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start < 0) return "";
  const jobsAt = lines.findIndex((line) => line === "jobs:");
  if (jobsAt < 0 || start < jobsAt) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i]!) || /^\S/.test(lines[i]!)) { end = i; break; }
  }
  return lines.slice(start, end).join("\n");
}
function jobNames(yaml: string): string[] {
  const lines = yaml.split("\n");
  const jobsAt = lines.indexOf("jobs:");
  return lines.slice(jobsAt + 1).map((l) => l.match(/^ {2}([A-Za-z0-9_-]+):\s*$/)?.[1]).filter((n): n is string => !!n);
}
function stripJsonc(text: string): unknown {
  return JSON.parse(text.split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n"));
}
function section(doc: string, heading: string): string {
  const start = doc.indexOf(`\n${heading}\n`);
  if (start < 0) return "";
  const rest = doc.slice(start + heading.length + 2);
  const next = rest.search(/\n## /);
  return next < 0 ? rest : rest.slice(0, next);
}

test("contract 14: the two new reusable workflows exist and are workflow_call only", () => {
  for (const name of ["fix-issues", "browser-flows"]) {
    const yaml = read(`.github/workflows/${name}.yml`);
    assert.ok(yaml, `${name}.yml exists`);
    assert.match(yaml, /^on:\n {2}workflow_call:\n/m, name);
    assert.ok(!/^ {2}(push|pull_request|pull_request_target|issues|issue_comment|schedule|workflow_dispatch):/m.test(yaml), `${name} has no direct trigger`);
    assert.match(yaml, /^permissions: \{\}$/m, `${name} starts with no permissions`);
  }
  assert.deepEqual(jobNames(read(".github/workflows/fix-issues.yml")), ["fix", "publish"]);
  assert.deepEqual(jobNames(read(".github/workflows/browser-flows.yml")), ["flows", "report"]);
  assert.deepEqual(jobNames(read(".github/workflows/pr-scan.yml")), ["run", "line-scan", "line-scan-report", "osv", "osv-report"]);
});

test("contract 14: every token step requests exactly its job's slice from the Worker table", async () => {
  const rows = await table();
  for (const name of WORKFLOW_FILES) {
    const yaml = read(`.github/workflows/${name}.yml`);
    for (const job of jobNames(yaml)) {
      const block = jobBlock(yaml, job);
      // OIDC signs the workflow and event. Preview preparation uses the same slice as its posting job.
      const row = rows.find((r) => r.workflow === `${name}.yml` && (r.job === job || (name === "preview-flows" && job === "prepare")));
      const tokenSteps = [...block.matchAll(/uses: bts-io\/codehawk\/actions\/token@[0-9a-f]{40} # bot code\n(?: {8}.*\n)*? {10}permissions: '([^']+)'/g)];
      const usesToken = block.includes("bts-io/codehawk/actions/token@");
      if (!row) {
        assert.ok(!usesToken, `${name}/${job} has no table row and must not mint`);
        assert.ok(!block.includes("id-token: write"), `${name}/${job} has no table row and must not get id-token: write`);
        continue;
      }
      assert.equal(tokenSteps.length, 1, `${name}/${job} has one token step`);
      assert.deepEqual(JSON.parse(tokenSteps[0]![1]!), row.permissions, `${name}/${job} slice`);
      assert.ok(block.includes("id-token: write"), `${name}/${job} grants id-token: write`);
    }
  }
  for (const row of rows) {
    if (row.workflow === "preview-flows.yml" && !existsSync(at(`.github/workflows/${row.workflow}`))) continue;
    assert.ok(jobNames(read(`.github/workflows/${row.workflow}`)).includes(row.job), `${row.workflow} has job ${row.job}`);
  }
});

test("contract 14: the fix job of fix-issues has no id-token and no App token", () => {
  const block = jobBlock(read(".github/workflows/fix-issues.yml"), "fix");
  assert.ok(block, "fix job exists");
  assert.ok(!block.includes("id-token"));
  assert.ok(!block.includes("actions/token@"));
  assert.match(block, /stage: fix/);
  const publish = jobBlock(read(".github/workflows/fix-issues.yml"), "publish");
  assert.match(publish, /stage: publish/);
  assert.ok(!publish.includes("actions/checkout@"), "publish has no checkout");
});

test("contract 14: browser-flows runs the app without id-token and reports in a separate job", () => {
  const block = jobBlock(read(".github/workflows/browser-flows.yml"), "flows");
  const install = block.indexOf("name: Install dependencies without secrets");
  const flows = block.indexOf("bts-io/codehawk/actions/flows@");
  assert.ok(install > 0 && flows > install, "install, then flows");
  assert.ok(!block.includes("id-token") && !block.includes("actions/token@"), "the run job has no OIDC and no App token");
  assert.match(block, /stage: run/);
  const report = jobBlock(read(".github/workflows/browser-flows.yml"), "report");
  assert.match(report, /needs: flows/);
  assert.match(report, /stage: report/);
  assert.ok(!report.includes("actions/checkout@"), "report has no checkout");
  assert.match(block, /docker run --rm --network none|docker run --rm -v "\$GITHUB_WORKSPACE:\/work"/);
  assert.match(block, /head\.repo\.full_name == github\.repository/);
  assert.match(block, /persist-credentials: false/);
});

test("contract 14: caller docs no longer put actions/token in a caller job", () => {
  for (const path of ["docs/fix-issues.md", "docs/browser-flows.md"]) {
    const doc = read(path);
    assert.ok(!/uses: bts-io\/codehawk\/actions\/token@/.test(doc), `${path} has no caller-side token step`);
  }
  assert.match(read("docs/fix-issues.md"), /uses: bts-io\/codehawk\/\.github\/workflows\/fix-issues\.yml@<release sha>/);
  assert.match(read("docs/browser-flows.md"), /uses: bts-io\/codehawk\/\.github\/workflows\/browser-flows\.yml@<release sha>/);
  const direct = section(read("docs/token-worker.md"), "## Use it from a workflow");
  assert.match(direct, /only Code Hawk's own reusable workflows/);
  assert.match(direct, /own App key/);
});

test("contract 14: the token action offers only the slice permissions", async () => {
  const action = read("actions/token/action.yml");
  for (const name of ["actions", "checks", "metadata"]) {
    assert.ok(!action.includes(`permission-${name}:`), `no permission-${name}`);
  }
  assert.ok(action.includes("permission-deployments:"));
  assert.deepEqual((await table()).filter((row) => "deployments" in row.permissions), [
    { workflow: "preview-flows.yml", job: "report", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write", deployments: "read" } },
  ]);
  assert.match(action, new RegExp(`default: ${WORKER_URL.replace(/[.]/g, "\\.")}\\n`));
});

test("contract 14: wrangler.jsonc declares the IP limiter, limits, releases, denylist and kill switch", () => {
  const config = stripJsonc(read("packages/worker/wrangler.jsonc")) as Record<string, any>;
  assert.deepEqual(config.ratelimits, [{ name: "SETUP_IP_LIMITER", namespace_id: "1402", simple: { limit: 60, period: 60 } }, { name: "TOKEN_IP_LIMITER", namespace_id: "1401", simple: { limit: 60, period: 60 } }]);
  assert.equal(config.vars.RATE_LIMIT_MAX, "60");
  assert.equal(config.vars.RATE_LIMIT_WINDOW_SECONDS, "60");
  assert.equal(config.vars.INSTALLATION_CACHE_SECONDS, "300");
  assert.deepEqual(config.vars.CODEHAWK_DENIED_INSTALLATIONS, []);
  assert.equal(config.vars.CODEHAWK_DISABLED, "0");
  assert.equal(typeof config.vars.CODEHAWK_RELEASES, "object");
  assert.ok(!Array.isArray(config.vars.CODEHAWK_RELEASES));
});

test("contract 14: every trusted release is a real tag at that commit", () => {
  const config = stripJsonc(read("packages/worker/wrangler.jsonc")) as Record<string, any>;
  const releases = config.vars?.CODEHAWK_RELEASES as Record<string, string> | undefined;
  assert.ok(releases && typeof releases === "object");
  for (const [tag, sha] of Object.entries(releases)) {
    assert.match(tag, /^v\d+\.\d+\.\d+$/);
    assert.match(sha, /^[0-9a-f]{40}$/);
    const actual = execFileSync("git", ["rev-parse", `${tag}^{commit}`], { cwd: root, encoding: "utf8" }).trim();
    assert.equal(actual, sha, tag);
  }
});

test("contract 14: the deploy job gets the App key without dev dependencies or the test suite", () => {
  const yaml = read(".forgejo/workflows/worker-deploy.yml");
  assert.deepEqual(jobNames(yaml), ["verify", "deploy"]);
  const verify = jobBlock(yaml, "verify");
  const deploy = jobBlock(yaml, "deploy");
  assert.ok(!verify.includes("secrets."), "verify sees no secrets");
  assert.match(verify, /- run: bun install --frozen-lockfile\n/);
  assert.match(verify, /- run: bun run verify\n/);
  assert.match(deploy, /needs: verify/);
  assert.match(deploy, /- run: bun install --frozen-lockfile --production\n/);
  assert.ok(!/bun install --frozen-lockfile\n/.test(deploy), "no full install in deploy");
  assert.ok(!deploy.includes("bun run verify") && !deploy.includes("vitest"), "no tests in deploy");
  assert.ok(deploy.includes("secrets.CODEHAWK_APP_PRIVATE_KEY"));
  const pkg = JSON.parse(read("packages/worker/package.json"));
  assert.match(pkg.dependencies?.wrangler ?? "", /^\d+\.\d+\.\d+$/, "wrangler is an exact production dependency");
  assert.equal(pkg.devDependencies?.wrangler, undefined);
  assert.match(pkg.scripts.deploy, /^wrangler deploy$/);
});

test("contract 14: no code path approves or merges a pull request", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(at(dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|mjs)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) files.push(path);
    }
  };
  for (const dir of ["packages/action/src", "packages/action/dist", "packages/shared/src", "packages/worker/src"]) {
    if (existsSync(at(dir))) walk(dir);
  }
  assert.ok(files.length > 10);
  for (const path of files) {
    const text = read(path);
    assert.ok(!text.includes("APPROVE"), `${path} never submits an APPROVE review`);
    assert.ok(!/pulls\/\$\{[^}]+\}\/merge|\/pulls\/\d+\/merge|"PUT"[^\n]*merge|\/merges\b/.test(text), `${path} never merges`);
  }
  const permissions = read("docs/permissions.md");
  assert.match(permissions, /never approves or merges/);
  assert.match(permissions, /approval from the App may count toward required reviews/);
});

test("contract 14: github-app.md freezes the App permissions and webhook events", () => {
  const frozen = section(read("docs/github-app.md"), "## Frozen permissions and events");
  assert.ok(frozen, "section exists");
  assert.match(frozen, /Any later change to these permissions or events needs every installer to accept it\./);
  assert.match(frozen, /`installation`/);
  assert.match(frozen, /`installation_repositories`/);
  assert.match(frozen, /No other webhook events/);
  for (const row of ["| Contents | Write |", "| Pull requests | Write |", "| Issues | Write |", "| Workflows | Write |", "| Metadata | Read |"]) {
    assert.ok(frozen.includes(row), row);
  }
});

test("contract 14: token-worker.md documents trust, limits, kill switch, URLs and privacy", () => {
  const doc = read("docs/token-worker.md");
  const trust = section(doc, "## Which workflows get tokens");
  for (const text of ["job_workflow_ref", "job_workflow_sha", "bts-io/codehawk", "CODEHAWK_RELEASES", "workflow_not_allowed", "workflow_event_not_allowed", "imposter", "not signed"]) {
    assert.ok(trust.includes(text), `trust section mentions ${text}`);
  }
  for (const file of ["pr-review.yml", "pr-scan.yml", "weekly-review.yml", "fix-request.yml", "fix-issues.yml", "browser-flows.yml"]) {
    assert.ok(trust.includes(file), file);
  }
  const limits = section(doc, "## Rate limits");
  for (const text of ["TOKEN_IP_LIMITER", "ip_rate_limited", "60 admissions", "five token requests", "Retry-After", "per Cloudflare location", "INSTALLATION_CACHE_SECONDS"]) {
    assert.ok(limits.includes(text), `limits section mentions ${text}`);
  }
  const ops = section(doc, "## Pausing the service");
  for (const text of ["CODEHAWK_DISABLED", "service_paused", "CODEHAWK_DENIED_INSTALLATIONS", "installation_denied", "no secret"]) {
    assert.ok(ops.includes(text), `pause section mentions ${text}`);
  }
  assert.ok(doc.includes(WORKER_URL), "names the Worker URL");
  const privacy = section(doc, "## Privacy");
  for (const text of ["msg", "outcome", "repository_id", "installation_id", "run_id", "event_name", "7 days", "single-use", "rate", "never stores", "Uninstalling"]) {
    assert.ok(privacy.includes(text), `privacy section mentions ${text}`);
  }
  for (const code of ["workflow_not_allowed", "workflow_event_not_allowed", "installation_denied", "ip_rate_limited", "permission_not_granted", "service_paused"]) {
    assert.match(doc, new RegExp(`\\| \`${code}\` \\| \\d{3} \\|`), `errors table has ${code}`);
  }
  assert.match(doc, /preview-flows\.yml[^\n]*deployments/);
});

test("contract 14: id-token jobs use only GitHub-owned or Code Hawk actions and never check out PR head code", () => {
  for (const file of readdirSync(at(".github/workflows")).filter((file) => /\.ya?ml$/.test(file))) {
    const name = file;
    const yaml = read(`.github/workflows/${file}`);
    for (const job of jobNames(yaml)) {
      const block = jobBlock(yaml, job);
      if (!block.includes("id-token: write")) continue;
      for (const [, uses] of block.matchAll(/uses: (\S+)/g)) {
        assert.ok(/^(actions\/|bts-io\/codehawk\/actions\/)/.test(uses!), `${name}/${job} uses ${uses}`);
      }
      for (const [, ref] of block.matchAll(/ref: (.+)/g)) {
        assert.ok(!/head\.sha|head_sha|head\.ref|head_ref/.test(ref!), `${name}/${job} checks out ${ref}`);
      }
    }
  }
});

test("contract 14: the token action takes an audience and no fixed App slug default", () => {
  const action = read("actions/token/action.yml");
  assert.match(action, /\n  audience:\n    description: [^\n]+\n    required: false\n    default: ""\n/);
  assert.match(action, /\n  app-slug:\n    description: [^\n]+\n    required: false\n    default: ""\n/);
  assert.match(action, /CODEHAWK_OIDC_AUDIENCE: \$\{\{ inputs\.audience \}\}/);
  for (const name of WORKFLOW_FILES) {
    const yaml = read(`.github/workflows/${name}.yml`);
    if (!yaml.includes("actions/token@")) continue;
    assert.match(yaml, /\n {6}token_worker_audience:\n/, `${name} exposes token_worker_audience`);
    assert.match(yaml, /audience: \$\{\{ inputs\.token_worker_audience \}\}/, `${name} forwards it`);
  }
});
