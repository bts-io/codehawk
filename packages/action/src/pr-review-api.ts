import type { GitHub, IssueComment } from "./github.ts";
import type { ChangedFile } from "./pr-diff.ts";
export interface PrFile extends ChangedFile { sha?: string }
export interface PullInfo { number?: number; title?: string; body?: string | null; draft?: boolean; state?: string; user?: { type?: string; login?: string }; head: { sha: string; ref?: string; repo?: { full_name?: string } }; base: { sha: string; ref?: string; repo?: { private?: boolean } }; changed_files?: number }
export interface Comparison { status: string; files?: PrFile[] }
export type PullReader = ReturnType<typeof createPullReader>;
import { ownBotLogin } from "./github.ts";
import { fingerprintOf } from "./github.ts";
import { MAX_FILE_BYTES } from "./pr-diff.ts";

export function createPullReader(github: Pick<GitHub, "request">, repo: string) {
  const base = `/repos/${repo}`;
  async function pages<T>(path: string, maxPages: number): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const { data } = await github.request("GET", `${path}?per_page=100&page=${page}`);
      all.push(...data);
      if (data.length < 100) return all;
    }
    throw new Error("PR pagination limit reached, stopping without a partial review");
  }
  return {
    async pull(number: number): Promise<PullInfo> {
      return (await github.request("GET", `${base}/pulls/${number}`)).data;
    },
    /** What changed between two commits, or null when GitHub has no such comparison. */
    async compare(since: string, head: string): Promise<Comparison | null> {
      const { data, status } = await github.request("GET", `${base}/compare/${since}...${head}`, undefined, { allow: [404, 422] });
      return status === 200 ? data : null;
    },
    files(number: number) { return pages<PrFile>(`${base}/pulls/${number}/files`, 30); },
    async known(number: number, botLogin: string) {
      const comments = await pages<IssueComment>(`${base}/pulls/${number}/comments`, 50);
      const own = comments.filter((c) => c.user?.type === "Bot" && ownBotLogin(c.user.login, botLogin) && fingerprintOf(c.body));
      return {
        fingerprints: new Set(own.map((c) => fingerprintOf(c.body))),
        titles: own.flatMap((c) => {
          const title = /^(?:Security|Bug): \[\w+\] ([^\n]+)/.exec(c.body!)?.[1];
          return title && c.path ? [{ file: c.path, title, source: "PR comment" }] : [];
        }),
      };
    },
    /** Code Hawk's findings still on current lines, oldest first. GitHub clears `line` once a finding is outdated. */
    async open(number: number, botLogin: string) {
      const comments = await pages<IssueComment & { line?: number | null }>(`${base}/pulls/${number}/comments`, 50);
      return comments
        .filter((c) => c.user?.type === "Bot" && ownBotLogin(c.user.login, botLogin) && fingerprintOf(c.body) && !c.in_reply_to_id && typeof c.line === "number" && c.path)
        .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
        .flatMap((c) => {
          const m = /^(Security|Bug): \[(blocker|small|theoretical)\] ([^\n]+)/.exec(c.body!);
          return m ? [{ title: m[3]!, kind: m[1] === "Security" ? "security" as const : "bug" as const, severity: m[2] as "blocker" | "small" | "theoretical", file: c.path!, line: c.line! }] : [];
        });
    },
    async source(file: { sha?: string; raw_url?: string; filename?: string }) {
      if (!/^[0-9a-f]{40,64}$/.test(file.sha ?? "")) return { reason: "no immutable file blob" };
      const { data, status } = await github.request("GET", `${base}/git/blobs/${file.sha}`, undefined, { allow: [404] });
      if (status === 404) return { reason: "file blob unavailable" };
      if (data.size > MAX_FILE_BYTES) return { reason: "very large file" };
      if (data.encoding !== "base64" || typeof data.content !== "string") return { reason: "no text file content" };
      const bytes = Buffer.from(data.content, "base64");
      if (bytes.includes(0)) return { reason: "binary file" };
      return { source: bytes.toString("utf8") };
    },
  };
}
