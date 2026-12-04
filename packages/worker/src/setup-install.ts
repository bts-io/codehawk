import { appJwt, importAppKey } from "./app-jwt";
import { configuration } from "./configuration";
import { GITHUB_TIMEOUT_MS, headers, revokeToken } from "./github";
import { AccessTokenResponse, WorkflowRepository } from "./schemas";
import { SETTINGS_PATH } from "../../shared/src/settings-file";
import { callerWorkflow, currentRelease, SETUP_COMMIT_MESSAGE, SETUP_SETTINGS_ONLY_COMMIT_MESSAGE, SETUP_WORKFLOW_PATH, setupBody, starterSettings } from "./setup-install-files";
import { upsertSetupPullRequest } from "../../shared/src/setup-pr";

export type SetupOutcome = "opened" | "opened_settings_only" | "archived" | "disabled" | "fork" | "empty" | "configured" | "pr_open" | "branch_exists" | "unavailable" | "invalid_branch" | "invalid_name" | "installation_denied" | "not_installed" | "refused" | "rate_limited" | "retry";
export type SetupResult = { outcome: SetupOutcome; retryAfter?: number };
export type SetupJob = { installationId: number; repositoryId: number; fullName: string; attempts: number };
export function validRepository(name: string): boolean {
  return WorkflowRepository.safeParse(name).success && name.split("/").every((part) => part !== "." && part !== "..");
}
export function safeBranch(name: unknown): name is string {
  return typeof name === "string" && name.length >= 1 && name.length <= 255 && !/[\x00-\x20\x7f~^:?*\[\\]/.test(name) &&
    !name.includes("..") && !name.includes("@{") && !/^[-/.]/.test(name) && !/(?:\/|\.|\.lock)$/.test(name) && !name.includes("//");
}
export function setupReadiness(env: Env) {
  if (env.CODEHAWK_DISABLED === "1") return { ok: false, reason: "paused" } as const;
  const config = configuration(env);
  if (!config) return { ok: false, reason: "not_configured" } as const;
  const release = currentRelease(config.releases);
  if (!release) return { ok: false, reason: "no_release" } as const;
  return { ok: true, release, workflowRepository: config.repository, denied: config.denied } as const;
}
export function retryWait(wait: number | null | undefined, attempts: number): number {
  return Math.max(1, Math.min(3600, wait != null && Number.isFinite(wait) ? wait : 60 * 2 ** attempts));
}
export function githubLimit(response: Response, now: number, attempts: number): SetupResult | null {
  if (response.status !== 429 && !(response.status === 403 && (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0"))) return null;
  const retry = response.headers.get("retry-after"), reset = response.headers.get("x-ratelimit-reset");
  const wait = retry !== null && /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) : reset !== null && /^\d+$/.test(reset) ? Number(reset) - now : null;
  return { outcome: "rate_limited", retryAfter: retryWait(wait, attempts) };
}
export async function setupRequest(env: Env, token: string, path: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(`${env.GITHUB_API_URL}${path}`, {
    method, headers: { ...headers(token), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), redirect: "manual", ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
export async function setupRepository(env: Env, job: SetupJob, now: number): Promise<SetupResult> {
  if (!validRepository(job.fullName)) return { outcome: "invalid_name" };
  const ready = setupReadiness(env);
  if (!ready.ok) return { outcome: "retry" };
  if (ready.denied.includes(job.installationId)) return { outcome: "installation_denied" };
  try {
    const jwt = await appJwt(env.CODEHAWK_APP_ID!, await importAppKey(env.CODEHAWK_APP_PRIVATE_KEY!), now);
    const mint = (workflows: boolean) => setupRequest(env, jwt, `/app/installations/${job.installationId}/access_tokens`, "POST", {
      repository_ids: [job.repositoryId], permissions: { contents: "write", pull_requests: "write", ...(workflows ? { workflows: "write" } : {}) },
    });
    let included = true, response = await mint(true);
    if (response.status === 422) { included = false; response = await mint(false); }
    const limit = githubLimit(response, now, job.attempts);
    if (limit) return limit;
    if (response.status === 403 || response.status === 404) return { outcome: "not_installed" };
    if (response.status !== 201) return { outcome: "retry" };
    const minted = AccessTokenResponse.safeParse(await response.json());
    if (!minted.success) return { outcome: "retry" };
    const token = minted.data.token;
    try {
      const prefix = `/repos/${job.fullName}`;
      const metadata = await setupRequest(env, token, prefix);
      const limited = githubLimit(metadata, now, job.attempts);
      if (limited) return limited;
      if ([301, 403, 404].includes(metadata.status)) return { outcome: "unavailable" };
      if (metadata.status !== 200) return { outcome: "retry" };
      const repo = await metadata.json<{ id: number; archived: boolean; disabled: boolean; fork: boolean; default_branch: string }>();
      if (repo.id !== job.repositoryId) return { outcome: "unavailable" };
      for (const key of ["archived", "disabled", "fork"] as const) if (repo[key]) return { outcome: key };
      if (!safeBranch(repo.default_branch)) return { outcome: "invalid_branch" };
      const ref = await setupRequest(env, token, `${prefix}/git/ref/heads/${repo.default_branch.split("/").map(encodeURIComponent).join("/")}`);
      const refLimit = githubLimit(ref, now, job.attempts);
      if (refLimit) return refLimit;
      if (ref.status === 404 || ref.status === 409) return { outcome: "empty" };
      if (ref.status !== 200 || !/^[0-9a-f]{40}$/.test((await ref.json<{ object?: { sha?: string } }>()).object?.sha ?? "")) return { outcome: "retry" };
      const file = await setupRequest(env, token, `${prefix}/contents/${SETTINGS_PATH}?ref=${encodeURIComponent(repo.default_branch)}`);
      const fileLimit = githubLimit(file, now, job.attempts);
      if (fileLimit) return fileLimit;
      if (file.status === 200) return { outcome: "configured" };
      if (file.status !== 404) return { outcome: "retry" };
      const workflow = callerWorkflow({ workflowRepository: ready.workflowRepository, release: ready.release });
      const write = (includeWorkflow: boolean) => upsertSetupPullRequest({ api: env.GITHUB_API_URL, token }, {
        repository: job.fullName, defaultBranch: repo.default_branch, createOnly: true,
        files: [...(includeWorkflow ? [{ path: SETUP_WORKFLOW_PATH, content: workflow }] : []), { path: SETTINGS_PATH, content: starterSettings() }],
        commitMessage: includeWorkflow ? SETUP_COMMIT_MESSAGE : SETUP_SETTINGS_ONLY_COMMIT_MESSAGE,
        body: setupBody({ variant: includeWorkflow ? "included" : "settings_only", release: ready.release, workflow }),
      });
      let result = await write(included);
      if (!result.ok && result.error === "refused" && included) { included = false; result = await write(false); }
      if (result.ok) return { outcome: included ? "opened" : "opened_settings_only" };
      if (result.error === "rate_limited") return { outcome: "rate_limited", retryAfter: retryWait(result.retryAfter, job.attempts) };
      if (result.error === "setup_pull_open") return { outcome: "pr_open" };
      if (result.error === "setup_branch_exists") return { outcome: "branch_exists" };
      return { outcome: result.error === "refused" ? "refused" : "retry" };
    } finally { await revokeToken(env, token); }
  } catch { return { outcome: "retry" }; }
}
