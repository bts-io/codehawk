import { DeniedInstallations } from "../schemas";
import { appJwt, importAppKey } from "../app-jwt";
import { setupFetch } from "./github";
import { currentSession, destroySession, nowSeconds, refuse } from "./app";
import type { SetupContext } from "./app";
export type Session = NonNullable<Awaited<ReturnType<typeof currentSession>>>;
function repositoryAdmission(c: SetupContext): number[] | Response {
  if (c.env.CODEHAWK_DISABLED === "1") return refuse(c, "service_paused");
  const denied = DeniedInstallations.safeParse(c.env.CODEHAWK_DENIED_INSTALLATIONS);
  return denied.success ? denied.data : refuse(c, "not_configured");
}
export async function userInstallations(c: SetupContext, session: Session, budget = { left: 30 }): Promise<{ ids: number[]; truncated: boolean } | Response> {
  const ids: number[] = [];
  for (let page = 1; page <= 10; page++) {
    if (budget.left-- <= 0) return { ids, truncated: true };
    const res = await setupFetch(c.env.GITHUB_API_URL, session.token, `/user/installations?per_page=100&page=${page}`);
    if (res.status === 401) { await destroySession(c, session.id); return refuse(c, "signed_out"); }
    if (res.status !== 200) return refuse(c, "github_error");
    const body = await res.json<{ installations: { id: number }[] }>();
    if (!Array.isArray(body.installations) || body.installations.some((v) => !Number.isSafeInteger(v.id))) return refuse(c, "github_error");
    ids.push(...body.installations.map((v) => v.id));
    if (body.installations.length < 100) return { ids, truncated: false };
  }
  return { ids, truncated: true };
}
export async function listRepositories(c: SetupContext): Promise<Response> {
  const denied = repositoryAdmission(c);
  if (denied instanceof Response) return denied;
  const session = await currentSession(c);
  if (!session) return refuse(c, "signed_out");
  const budget = { left: 30 };
  const installations = await userInstallations(c, session, budget);
  if (installations instanceof Response) return installations;
  let truncated = installations.truncated;
  const repositories = new Map<string, { full_name: string; installation_id: number }>();
  for (const id of installations.ids) {
    if (denied.includes(id)) continue;
    for (let page = 1; page <= 10; page++) {
      if (budget.left-- <= 0) { truncated = true; break; }
      const res = await setupFetch(c.env.GITHUB_API_URL, session.token, `/user/installations/${id}/repositories?per_page=100&page=${page}`);
      if (res.status === 401) { await destroySession(c, session.id); return refuse(c, "signed_out"); }
      if (res.status !== 200) return refuse(c, "github_error");
      const body = await res.json<{ repositories: { full_name: string; archived?: boolean; permissions?: { push?: boolean } }[] }>();
      if (!Array.isArray(body.repositories)) return refuse(c, "github_error");
      for (const repo of body.repositories) if (typeof repo.full_name === "string" && repo.permissions?.push === true && repo.archived !== true) repositories.set(repo.full_name.toLowerCase(), { full_name: repo.full_name, installation_id: id });
      if (body.repositories.length < 100) break;
      if (page === 10) truncated = true;
    }
    if (budget.left <= 0) { truncated = true; break; }
  }
  return c.json({ repositories: [...repositories.values()].sort((a, b) => a.full_name.toLowerCase().localeCompare(b.full_name.toLowerCase())), truncated });
}
export async function repositoryAccess(c: SetupContext, session: Session, repository: string): Promise<{ installationId: number; defaultBranch: string; repositoryId: number; jwt: string } | Response> {
  const denied = repositoryAdmission(c);
  if (denied instanceof Response) return denied;
  const res = await setupFetch(c.env.GITHUB_API_URL, session.token, `/repos/${repository}`);
  if (res.status === 401) { await destroySession(c, session.id); return refuse(c, "signed_out"); }
  if (res.status === 403) return refuse(c, "organization_blocked");
  if (res.status === 404) return refuse(c, "write_access_required");
  if (res.status !== 200) return refuse(c, "github_error");
  const repo = await res.json<{ id: number; default_branch: string; archived: boolean; permissions?: { push?: boolean } }>();
  if (repo.permissions?.push !== true || repo.archived) return refuse(c, "write_access_required");
  if (!Number.isSafeInteger(repo.id) || repo.id <= 0) return refuse(c, "github_error");
  if (typeof repo.default_branch !== "string" || !repo.default_branch) return refuse(c, "github_error");
  const jwt = await appJwt(c.env.CODEHAWK_APP_ID!, await importAppKey(c.env.CODEHAWK_APP_PRIVATE_KEY!), nowSeconds());
  const installation = await setupFetch(c.env.GITHUB_API_URL, jwt, `/repos/${repository}/installation`);
  if ([403, 404].includes(installation.status)) return refuse(c, "not_installed");
  if (installation.status !== 200) return refuse(c, "github_error");
  const body = await installation.json<{ id: number; suspended_at?: string | null }>();
  if (denied.includes(body.id)) return refuse(c, "installation_denied");
  const installations = await userInstallations(c, session);
  if (installations instanceof Response) return installations;
  if (!installations.ids.includes(body.id) || body.suspended_at) return refuse(c, "not_installed");
  c.get("log").installation_id = body.id;
  return { installationId: body.id, defaultBranch: repo.default_branch, repositoryId: repo.id, jwt };
}
export async function mint(c: SetupContext, access: { installationId: number; repositoryId: number; jwt: string }, permission: "read" | "write"): Promise<string | null> {
  const res = await setupFetch(c.env.GITHUB_API_URL, access.jwt, `/app/installations/${access.installationId}/access_tokens`, { method: "POST", body: JSON.stringify({ repository_ids: [access.repositoryId], permissions: { contents: permission, pull_requests: permission } }) });
  if (res.status !== 201) return null;
  const body = await res.json<{ token?: unknown }>();
  return typeof body.token === "string" && body.token.startsWith("ghs_") ? body.token : null;
}
export async function revokeInstallation(c: SetupContext, token: string): Promise<void> {
  try { await setupFetch(c.env.GITHUB_API_URL, token, "/installation/token", { method: "DELETE" }); } catch { /* Token revocation is attempted on every path. */ }
}
