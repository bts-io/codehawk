// Dev server only. page.ts imports this behind import.meta.env.DEV, so production builds never include it.
// Canned setup API answers let the checklist be previewed without the token Worker:
//   /setup/                    signed out
//   /setup/?preview=signed-in  two repositories, one with an open setup pull request
//   /setup/?preview=one-repo   a single repository, selected automatically
//   /setup/?preview=no-repos   signed in, App not installed anywhere
//   /setup/?preview=custom     a single repository using a provider from its settings file
import { MODEL_CATALOG } from "../../../packages/shared/src/model-catalog";

const catalog = {
  providers: ["openai", "anthropic", "google", "cloudflare"],
  models: MODEL_CATALOG,
  upstreams: ["openai", "anthropic", "google"],
  roles: ["pr_review", "pr_summary", "pr_reply", "weekly_security", "weekly_bug", "weekly_confirm"],
  cap_jobs: ["pr_review", "pr_reply", "weekly"],
  secrets: { openai: "CODEHAWK_OPENAI_API_KEY", anthropic: "CODEHAWK_ANTHROPIC_API_KEY", google: "CODEHAWK_GOOGLE_API_KEY", cloudflare: "CODEHAWK_GATEWAY_TOKEN" },
};
const caps = { pr_review: 1, pr_reply: 0.1, weekly: null };
const settings: Record<string, unknown> = {
  "octo-org/widgets": { source: "setup_pull", pull_url: "https://github.com/octo-org/widgets/pull/1", editable: true, reason: null, locked_roles: [], form: { provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" } }, caps } },
  "octo-org/website": { source: "default_branch", pull_url: null, editable: true, reason: null, locked_roles: [], form: { provider: "anthropic", model: "claude-sonnet-5", jobs: {}, caps } },
};
const customRepository = "octo-org/custom";
const customSettings = {
  source: "default_branch", pull_url: null, editable: true, reason: null, connection: "custom", locked_roles: ["weekly_confirm"],
  form: { provider: "openai-compatible", model: "vendor/reviewer", jobs: {}, caps: { ...caps, pr_review: 2 } },
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const signedOut = () => json({ error: "signed_out", message: "Sign in to continue." }, 401);

export async function previewFetch(path: string, init: RequestInit, mode: string | null): Promise<Response> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  const url = new URL(path, location.origin), signedIn = mode === "signed-in" || mode === "one-repo" || mode === "no-repos" || mode === "custom";
  if (url.pathname === "/setup/api/catalog") return json(catalog);
  if (!signedIn) return signedOut();
  if (url.pathname === "/setup/api/session") return json({ login: "octocat", csrf: "preview" });
  if (url.pathname === "/setup/api/logout") return new Response(null, { status: 204 });
  if (url.pathname === "/setup/api/repositories") {
    const names = mode === "custom" ? [customRepository] : mode === "no-repos" ? [] : mode === "one-repo" ? ["octo-org/widgets"] : Object.keys(settings);
    return json({ repositories: names.map((full_name) => ({ full_name })), truncated: false });
  }
  if (url.pathname === "/setup/api/settings" && init.method === "POST") {
    const { repository } = JSON.parse(String(init.body)) as { repository: string };
    const created = repository !== "octo-org/widgets";
    const number = created ? 2 : 1;
    return json({ changed: true, created, pull_url: `https://github.com/${repository}/pull/${number}`, pull_number: number });
  }
  if (url.pathname === "/setup/api/settings") {
    const repository = url.searchParams.get("repository");
    return json({ repository, ...(repository === customRepository ? customSettings : settings[repository ?? ""]) as object });
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}
