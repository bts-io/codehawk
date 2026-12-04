export const GITHUB_TIMEOUT_MS = 10_000;
export const SETUP_BRANCH = "codehawk/setup";
export const SETUP_PULL_TITLE = "Set up Code Hawk";
export type SetupGitHub = { api: string; token: string; userAgent?: string; fetch?: typeof fetch };
type Pull = { number: number; url: string; headSha: string };
type Failure = { ok: false; error: "setup_branch_exists" | "setup_branch_moved" | "setup_pull_open" | "refused" | "github_error" } | { ok: false; error: "rate_limited"; retryAfter: number | null };
class GitHubFailure extends Error {
  readonly result: Failure;
  constructor(result: Failure) { super(result.error); this.result = result; }
}
function fail(error: Exclude<Failure["error"], "rate_limited">): never { throw new GitHubFailure({ ok: false, error }); }
function rateLimit(response: Response): Failure | null {
  if (response.status !== 429 && !(response.status === 403 && (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0"))) return null;
  const retry = response.headers.get("retry-after"), reset = response.headers.get("x-ratelimit-reset");
  const wait = retry !== null && /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) : reset !== null && /^\d+$/.test(reset) ? Math.max(0, Number(reset) - Math.floor(Date.now() / 1000)) : null;
  return { ok: false, error: "rate_limited", retryAfter: wait !== null && Number.isFinite(wait) ? wait : null };
}
async function request(gh: SetupGitHub, repository: string, path: string, method = "GET", body?: unknown): Promise<Response> {
  const response = await (gh.fetch ?? globalThis.fetch)(`${gh.api}/repos/${repository}${path}`, {
    method, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), redirect: "manual",
    headers: { Authorization: `Bearer ${gh.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": gh.userAgent ?? "codehawk-setup", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const limited = rateLimit(response);
  if (limited) throw new GitHubFailure(limited);
  return response;
}
async function data<T>(response: Response, status: number): Promise<T> {
  if (response.status !== status) fail("github_error");
  return response.json() as Promise<T>;
}
async function findPull(gh: SetupGitHub, repository: string, defaultBranch?: string): Promise<Pull | null> {
  if (defaultBranch === undefined) {
    const metadata = await data<{ default_branch: string }>(await request(gh, repository, ""), 200);
    defaultBranch = metadata.default_branch;
    if (typeof defaultBranch !== "string") fail("github_error");
  }
  const query = new URLSearchParams({ state: "open", head: `${repository.split("/")[0]}:${SETUP_BRANCH}`, per_page: "10" });
  const pulls = await data<{ number: number; html_url: string; head: { sha: string; repo: { full_name: string } | null }; base: { ref: string } }[]>(await request(gh, repository, `/pulls?${query}`), 200);
  if (!Array.isArray(pulls)) fail("github_error");
  const pull = pulls.find((p) => p.head?.repo?.full_name?.toLowerCase() === repository.toLowerCase() && p.base?.ref === defaultBranch);
  if (!pull) return null;
  if (!Number.isSafeInteger(pull.number) || typeof pull.html_url !== "string" || typeof pull.head.sha !== "string") fail("github_error");
  return { number: pull.number, url: pull.html_url, headSha: pull.head.sha };
}
export async function findSetupPull(gh: SetupGitHub, repository: string, defaultBranch?: string): Promise<Pull | null | "error"> {
  try { return await findPull(gh, repository, defaultBranch); } catch { return "error"; }
}
export async function upsertSetupPullRequest(gh: SetupGitHub, input: {
  repository: string; defaultBranch: string; createOnly?: boolean; title?: string; expectedBase?: string;
  files: { path: string; content: string }[]; commitMessage: string; body: string;
}): Promise<{ ok: true; created: boolean; number: number; url: string } | Failure> {
  const { repository, defaultBranch } = input;
  let createdBranch = false;
  try {
    const pull = await findPull(gh, repository, defaultBranch);
    if (pull && input.createOnly) fail("setup_pull_open");
    let parent = pull?.headSha;
    if (!pull) {
      const branch = await request(gh, repository, `/git/ref/heads/${SETUP_BRANCH}`);
      if (branch.status === 200) {
        // A merged setup pull request leaves its branch behind unless the repository deletes
        // head branches. Replace it only when every commit on it is already on the default
        // branch. A branch with commits of its own may be someone's work, so it is refused.
        const leftover = await data<{ object?: { sha?: unknown } }>(branch, 200);
        const sha = leftover.object?.sha;
        if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) fail("github_error");
        const base = defaultBranch.split("/").map(encodeURIComponent).join("/");
        const compare = await data<{ ahead_by?: unknown }>(await request(gh, repository, `/compare/${base}...${sha}`), 200);
        if (compare.ahead_by !== 0) fail("setup_branch_exists");
        const removed = await request(gh, repository, `/git/refs/heads/${SETUP_BRANCH}`, "DELETE");
        if (removed.status !== 204) fail("github_error");
      } else if (branch.status !== 404) fail("github_error");
      const ref = await data<{ object: { sha: string } }>(await request(gh, repository, `/git/ref/heads/${defaultBranch.split("/").map(encodeURIComponent).join("/")}`), 200);
      parent = ref.object.sha;
    }
    if (!parent || typeof parent !== "string") fail("github_error");
    if (input.expectedBase !== undefined && parent !== input.expectedBase) fail("setup_branch_moved");
    const base = await data<{ tree: { sha: string } }>(await request(gh, repository, `/git/commits/${encodeURIComponent(parent)}`), 200);
    if (typeof base.tree?.sha !== "string") fail("github_error");
    const tree = await data<{ sha: string }>(await request(gh, repository, "/git/trees", "POST", {
      base_tree: base.tree.sha,
      tree: input.files.map(({ path, content }) => ({ path, mode: "100644", type: "blob", content })),
    }), 201);
    if (typeof tree.sha !== "string") fail("github_error");
    const commit = await data<{ sha: string }>(await request(gh, repository, "/git/commits", "POST", { message: input.commitMessage, tree: tree.sha, parents: [parent] }), 201);
    if (typeof commit.sha !== "string") fail("github_error");
    if (pull) {
      const updated = await request(gh, repository, `/git/refs/heads/${SETUP_BRANCH}`, "PATCH", { sha: commit.sha, force: false });
      if (updated.status === 422) fail("setup_branch_moved");
      if (updated.status !== 200) fail("github_error");
      return { ok: true, created: false, number: pull.number, url: pull.url };
    }
    const ref = await request(gh, repository, "/git/refs", "POST", { ref: `refs/heads/${SETUP_BRANCH}`, sha: commit.sha });
    if (ref.status === 422) {
      let message: unknown;
      try { message = (await ref.json() as { message?: unknown }).message; } catch { /* Other refusal bodies need no parsing. */ }
      if (message === "Reference already exists") fail("setup_branch_exists");
    }
    if ([403, 404, 409, 422].includes(ref.status)) fail("refused");
    if (ref.status !== 201) fail("github_error");
    createdBranch = true;
    const opened = await data<{ number: number; html_url: string }>(await request(gh, repository, "/pulls", "POST", { title: input.title ?? SETUP_PULL_TITLE, head: SETUP_BRANCH, base: defaultBranch, body: input.body, maintainer_can_modify: false }), 201);
    if (!Number.isSafeInteger(opened.number) || typeof opened.html_url !== "string") fail("github_error");
    createdBranch = false;
    return { ok: true, created: true, number: opened.number, url: opened.html_url };
  } catch (error) {
    if (createdBranch) {
      try { await request(gh, repository, `/git/refs/heads/${SETUP_BRANCH}`, "DELETE"); } catch { /* Cleanup is best effort, without logging upstream details. */ }
    }
    return error instanceof GitHubFailure ? error.result : { ok: false, error: "github_error" };
  }
}

export type UpsertInput = Parameters<typeof upsertSetupPullRequest>[1];
export type UpsertResult = Awaited<ReturnType<typeof upsertSetupPullRequest>>;
