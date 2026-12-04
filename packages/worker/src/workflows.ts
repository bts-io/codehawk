import type { OidcClaims } from "./schemas";

export type Level = "read" | "write";
export type WorkflowJob = { workflow: string; job: string; events: readonly string[]; permissions: Readonly<Record<string, Level>> };
export const TRUSTED_WORKFLOW_REPOSITORY = "bts-io/codehawk";
const rows: WorkflowJob[] = [
  { workflow: "pr-review.yml", job: "review", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write", issues: "read" } },
  { workflow: "pr-review.yml", job: "reply", events: ["pull_request_review_comment", "issue_comment"], permissions: { contents: "read", pull_requests: "write", issues: "read" } },
  { workflow: "pr-scan.yml", job: "line-scan-report", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write" } },
  { workflow: "pr-scan.yml", job: "osv-report", events: ["pull_request"], permissions: { pull_requests: "write" } },
  { workflow: "weekly-review.yml", job: "review", events: ["schedule", "workflow_dispatch"], permissions: { contents: "read", issues: "write" } },
  { workflow: "fix-request.yml", job: "publish", events: ["issue_comment", "pull_request_review_comment"], permissions: { contents: "write", pull_requests: "write", issues: "write" } },
  { workflow: "fix-issues.yml", job: "publish", events: ["issues", "workflow_dispatch"], permissions: { contents: "write", pull_requests: "write", issues: "write" } },
  { workflow: "browser-flows.yml", job: "report", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write" } },
  { workflow: "preview-flows.yml", job: "report", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write", deployments: "read" } },
  { workflow: "settings-command.yml", job: "apply", events: ["issue_comment"], permissions: { contents: "write", pull_requests: "write", issues: "write" } },
];
export const WORKFLOW_JOBS: readonly WorkflowJob[] = Object.freeze(rows.map((row) => Object.freeze({ ...row, events: Object.freeze(row.events), permissions: Object.freeze(row.permissions) })));
export const RELATED_WORKFLOWS = Object.freeze([Object.freeze({ workflow: "pr-review.yml", events: Object.freeze(["pull_request"]) })]);
export const EXCHANGE_ALLOWLIST: Readonly<Record<string, readonly Level[]>> = Object.freeze({
  contents: Object.freeze(["read", "write"] as const),
  pull_requests: Object.freeze(["read", "write"] as const),
  issues: Object.freeze(["read", "write"] as const),
  deployments: Object.freeze(["read"] as const),
});
export function workflowSlice(workflow: string, event: string): Record<string, Level> | null {
  const matching = WORKFLOW_JOBS.filter((row) => row.workflow === workflow && row.events.includes(event));
  if (!matching.length) return null;
  const slice: Record<string, Level> = {};
  for (const row of matching) for (const [name, level] of Object.entries(row.permissions)) {
    if (slice[name] !== "write") slice[name] = level;
  }
  return slice;
}
export type TrustResult = { ok: true; workflow: string } | { ok: false; error: "workflow_not_allowed" | "workflow_event_not_allowed" };
export function trustedWorkflow(
  claims: OidcClaims, releases: Record<string, string>, table: readonly { workflow: string; events: readonly string[] }[],
  repository = TRUSTED_WORKFLOW_REPOSITORY,
): TrustResult {
  const refused = { ok: false, error: "workflow_not_allowed" } as const;
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)@(.+)$/.exec(claims.job_workflow_ref);
  const sha = claims.job_workflow_sha;
  if (!match || `${match[1]}/${match[2]}`.toLowerCase() !== repository.toLowerCase() || !sha || !/^[0-9a-f]{40}$/.test(sha)) return refused;
  const file = match[3]!;
  const ref = match[4]!;
  const rows = table.filter((row) => row.workflow === file);
  if (!rows.length) return refused;
  const tag = /^refs\/tags\/(v\d+\.\d+\.\d+)$/.exec(ref)?.[1];
  if (tag ? releases[tag] !== sha : !/^[0-9a-f]{40}$/.test(ref) || ref !== sha || !Object.values(releases).includes(sha)) return refused;
  if (!rows.some((row) => row.events.includes(claims.event_name))) return { ok: false, error: "workflow_event_not_allowed" };
  return { ok: true, workflow: file };
}
