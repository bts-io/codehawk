export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type GitHub = ReturnType<typeof createGitHub>;
export interface Issue { number: number; title: string; body?: string | null; state: string; html_url?: string; pull_request?: unknown; labels?: { name: string }[]; user?: { type?: string; login?: string }; reactions?: Record<string, number> }
export interface IssueComment { id?: number; body?: string | null; user?: { login?: string; type?: string }; html_url?: string; in_reply_to_id?: number; path?: string; line?: number; commit_id?: string; diff_hunk?: string; created_at?: string; issue_url?: string; reactions?: Record<string, number> }
export interface ReviewComment { path: string; line: number; startLine?: number | undefined; body: string }
export const BOT_LABEL = "codehawk";

/** Every label the bot puts on an issue, created once if missing. */
export const LABELS = [
  { name: BOT_LABEL, color: "5319e7", description: "Filed by Code Hawk" },
  { name: "info", color: "0075ca", description: "Information recorded for reference" },
  { name: "bug", color: "d73a4a", description: "Something isn't working" },
  { name: "security", color: "b60205", description: "A security weakness" },
  { name: "severity: blocker", color: "b60205", description: "Data loss, a secret leak or a wrong result a real user hits" },
  { name: "severity: small", color: "fbca04", description: "A real fault with a small fix" },
  { name: "severity: theoretical", color: "c5def5", description: "Possible in principle, unlikely in practice" },
];

const MAX_PAGES = 50;

const MARKER = /<!--\s*codehawk:fp=([0-9a-f]+)\s*-->/;

export const fingerprintMarker = (fp: string) => `<!-- codehawk:fp=${fp} -->`;

export function ownBotLogin(login: unknown, botLogin: unknown) {
  return login === botLogin;
}

export function hasMarker(body: unknown, marker: string) {
  return String(body ?? "").includes(marker);
}

export function fingerprintOf(body: unknown) {
  return MARKER.exec(String(body ?? ""))?.[1] ?? null;
}

/** A zero-width space after every @ that would mention a person or team, so nothing the bot posts pings anyone. */
export function defang(text: unknown) {
  return String(text ?? "").replace(/(^|[^\w])@(?=[\w-])/g, "$1@​");
}

export function modelText(text: unknown) {
  let clean = String(text ?? "");
  while (/<!--|-->/.test(clean)) clean = clean.replace(/<!--|-->/g, "");
  return clean;
}

export function blobUrl(repo: string, sha: string, path: string, line?: number | null) {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${repo}/blob/${sha}/${encoded}${line ? `#L${line}` : ""}`;
}

export class GitHubError extends Error {
  declare status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

/**
 * A thin REST client for one repository, using the Code Hawk App token in GITHUB_TOKEN. Everything it posts is
 * defanged here, so no caller can forget.
 */
export function createGitHub({ repo, token = process.env.GITHUB_TOKEN, fetch = globalThis.fetch, apiBase = "https://api.github.com" }: { repo: string; token?: string | undefined; fetch?: Fetch; apiBase?: string }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new GitHubError(`"${repo}" is not an owner/name repository`);
  if (!token) throw new GitHubError("GITHUB_TOKEN is required");

  async function request(method: string, path: string, body?: unknown, { allow = [] }: { allow?: number[] } = {}) {
    const response = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok && !allow.includes(response.status)) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new GitHubError(`${method} ${path} answered ${response.status}: ${detail}`, response.status);
    }
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null };
  }

  const MAX_TEXT = 5 * 1024 * 1024;
  const MAX_HOPS = 5;

  /**
   * A text answer (for example an Actions job log). Redirects are followed by hand so the token never goes to another
   * origin, and only the last 5 MiB is kept.
   */
  async function requestText(method: string, path: string) {
    let url = `${apiBase}${path}`;
    const origin = new URL(apiBase).origin;
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const sameOrigin = new URL(url).origin === origin;
      const response = await fetch(url, {
        method,
        redirect: "manual",
        headers: sameOrigin
          ? { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" }
          : {},
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) throw new GitHubError(`${method} ${path} redirected without a location`, response.status);
        url = new URL(location, url).toString();
        continue;
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new GitHubError(`${method} ${path} answered ${response.status}: ${detail}`, response.status);
      }
      const text = await response.text();
      return text.length > MAX_TEXT ? text.slice(text.length - MAX_TEXT) : text;
    }
    throw new GitHubError(`${method} ${path} redirected too many times`);
  }

  const base = `/repos/${repo}`;

  /** Every issue, open and closed, that carries `label`. Pull requests are left out. */
  async function listIssuesWithLabel(label = BOT_LABEL) {
    const issues: Issue[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const query = `labels=${encodeURIComponent(label)}&state=all&per_page=100&page=${page}`;
      const { data } = await request("GET", `${base}/issues?${query}`);
      issues.push(...data.filter((i: Issue) => !i.pull_request));
      if (data.length < 100) return issues;
    }
    throw new GitHubError(`More than ${MAX_PAGES * 100} issues carry "${label}", stopping rather than reading on`);
  }

  /** Bot issues by the fingerprint in their hidden marker, open and closed alike. */
  async function issuesByFingerprint() {
    const byFp = new Map();
    for (const issue of await listIssuesWithLabel(BOT_LABEL)) {
      const fp = fingerprintOf(issue.body);
      if (fp && !byFp.has(fp)) byFp.set(fp, { number: issue.number, state: issue.state, title: issue.title, url: issue.html_url });
    }
    return byFp;
  }

  async function createIssue({ title, body, labels }: { title: string; body: string; labels: string[] }) {
    const { data } = await request("POST", `${base}/issues`, { title: defang(title), body: defang(body), labels });
    return { number: data.number, url: data.html_url };
  }

  async function comment(number: number, body: string) {
    const { data } = await request("POST", `${base}/issues/${number}/comments`, { body: defang(body) });
    return { id: data.id, url: data.html_url };
  }

  /** Every comment on an issue or pull request, oldest first. */
  async function listIssueComments(number: number) {
    const comments: IssueComment[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data } = await request("GET", `${base}/issues/${number}/comments?per_page=100&page=${page}`);
      comments.push(...data);
      if (data.length < 100) return comments;
    }
    throw new GitHubError(`More than ${MAX_PAGES * 100} comments on #${number}, stopping rather than reading on`);
  }

  /** An answer in a review comment thread. `commentId` is the thread's first comment. */
  async function replyToReviewComment(pull: number, commentId: number, body: string) {
    const { data } = await request("POST", `${base}/pulls/${pull}/comments/${commentId}/replies`, { body: defang(body) });
    return { id: data.id, url: data.html_url };
  }

  async function updateComment(id: number, body: string) {
    const { data } = await request("PATCH", `${base}/issues/comments/${id}`, { body: defang(body) });
    return { id: data.id, url: data.html_url };
  }

  /** A review on the pull request's `commitId` with comments on lines of the new side. Posted as a comment, never an approval. */
  async function createReview({ pull, commitId, body, comments }: { pull: number; commitId: string; body: string; comments: ReviewComment[] }) {
    const payload = {
      commit_id: commitId,
      event: "COMMENT",
      body: defang(body),
      comments: comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT",
        ...(c.startLine ? { start_line: c.startLine, start_side: "RIGHT" } : {}), body: defang(c.body) })),
    };
    const { data } = await request("POST", `${base}/pulls/${pull}/reviews`, payload);
    return { id: data.id, url: data.html_url };
  }

  /** Creates each label that is missing. A label that already exists (422) is left as it is. */
  async function ensureLabels(labels = LABELS) {
    const created = [];
    for (const label of labels) {
      const { status, data } = await request("POST", `${base}/labels`, label, { allow: [422] });
      if (status === 201) created.push(label.name);
      else if (!data?.errors?.some((e: { code: string; }) => e.code === "already_exists")) {
        throw new GitHubError(`Label "${label.name}" could not be created: ${JSON.stringify(data).slice(0, 300)}`, status);
      }
    }
    return created;
  }

  /** A pull request, draft or not. Title and body are defanged. */
  async function createPull({ title, head, base: baseBranch, body, draft = false }: { title: string; head: string; base: string; body: string; draft?: boolean }) {
    const { data } = await request("POST", `${base}/pulls`, { title: defang(title), head, base: baseBranch, body: defang(body), draft });
    return { number: data.number, url: data.html_url, nodeId: data.node_id };
  }

  /** Removes a label from an issue. A label that is not on it is not an error. */
  async function removeLabel(number: number, name: string) {
    await request("DELETE", `${base}/issues/${number}/labels/${encodeURIComponent(name)}`, undefined, { allow: [404] });
  }

  return { request, requestText, createPull, removeLabel, listIssuesWithLabel, issuesByFingerprint, createIssue, comment, listIssueComments, updateComment, createReview, replyToReviewComment, ensureLabels };
}
