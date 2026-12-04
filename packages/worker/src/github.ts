export const GITHUB_TIMEOUT_MS = 10_000;
import { AccessTokenResponse, CONSENT_MAX_BYTES, CONSENT_PATH, ContentFileResponse, InstallationResponse, PullResponse, RepositoryVisibilityResponse } from "./schemas";

export function headers(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "codehawk-token",
  };
}

export async function getInstallation(env: Env, repository: string, jwt: string): Promise<
  { ok: true; id: number } | { ok: false; error: "not_installed" | "github_error" }
> {
  try {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${repository}/installation`, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), headers: headers(jwt) });
    if (response.status === 404) return { ok: false, error: "not_installed" };
    if (response.status === 200) {
      const parsed = InstallationResponse.safeParse(await response.json());
      if (parsed.success) return typeof parsed.data.suspended_at === "string" ? { ok: false, error: "not_installed" } : { ok: true, id: parsed.data.id };
    }
  } catch {
    // Upstream bodies and exception details never cross this boundary.
  }
  return { ok: false, error: "github_error" };
}

export async function createToken(
  env: Env, installationId: number, repositoryId: string, permissions: Record<string, string>, jwt: string,
): Promise<{ ok: true; token: string; expires_at: string } | { ok: false; error: "permission_not_granted" | "not_installed" | "github_error" }> {
  try {
    const response = await fetch(`${env.GITHUB_API_URL}/app/installations/${installationId}/access_tokens`, {
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), method: "POST",
      headers: { ...headers(jwt), "Content-Type": "application/json" },
      body: JSON.stringify({ repository_ids: [Number(repositoryId)], permissions }),
    });
    if (response.status === 422) return { ok: false, error: "permission_not_granted" };
    if (response.status === 403 || response.status === 404) return { ok: false, error: "not_installed" };
    if (response.status === 201) {
      const parsed = AccessTokenResponse.safeParse(await response.json());
      if (parsed.success) return { ok: true, ...parsed.data };
    }
  } catch { /* Upstream details do not cross this boundary. */ }
  return { ok: false, error: "github_error" };
}

export async function checkPull(env: Env, repository: string, number: string, token: string): Promise<"same" | "fork" | "error"> {
  try {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${repository}/pulls/${number}`, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), headers: headers(token) });
    if (response.status !== 200) return "error";
    const parsed = PullResponse.safeParse(await response.json());
    if (!parsed.success) return "error";
    const head = parsed.data.head.repo;
    return head && head.full_name.toLowerCase() === repository.toLowerCase() ? "same" : "fork";
  } catch {
    return "error";
  }
}

export async function revokeToken(env: Env, token: string): Promise<void> {
  try {
    await fetch(`${env.GITHUB_API_URL}/installation/token`, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), method: "DELETE", headers: headers(token) });
  } catch {
    // Revocation is attempted before refusing a pull request. Its result is deliberately ignored.
  }
}

export async function createNamedToken(
  env: Env, installationId: number, repositories: string[], permissions: Record<string, string>, jwt: string,
): Promise<{ token: string; expires_at: string } | null> {
  try {
    const response = await fetch(`${env.GITHUB_API_URL}/app/installations/${installationId}/access_tokens`, {
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      method: "POST",
      headers: { ...headers(jwt), "Content-Type": "application/json" },
      body: JSON.stringify({ repositories, permissions }),
    });
    if (response.status !== 201) return null;
    const parsed = AccessTokenResponse.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function readConsent(env: Env, repository: string, token: string): Promise<
  { ok: true; text: string } | { ok: false; reason: "no_consent_file" | "invalid_consent_file" } | { ok: false; error: "github_error" }
> {
  try {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${repository}/contents/${CONSENT_PATH}`, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), headers: headers(token) });
    if (response.status === 404) return { ok: false, reason: "no_consent_file" };
    if (response.status !== 200) return { ok: false, error: "github_error" };
    let file;
    try { file = ContentFileResponse.safeParse(await response.json()); } catch { return { ok: false, reason: "invalid_consent_file" }; }
    if (!file.success || file.data.size > CONSENT_MAX_BYTES) return { ok: false, reason: "invalid_consent_file" };
    try {
      const binary = atob(file.data.content.replace(/\s/g, ""));
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      return { ok: true, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch {
      return { ok: false, reason: "invalid_consent_file" };
    }
  } catch {
    return { ok: false, error: "github_error" };
  }
}

export async function getRepositoryVisibility(env: Env, repository: string, token: string): Promise<{ private: boolean } | null> {
  try {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${repository}`, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), headers: headers(token) });
    if (response.status !== 200) return null;
    const parsed = RepositoryVisibilityResponse.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
