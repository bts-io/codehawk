import { GITHUB_TIMEOUT_MS, headers } from "../github";
export async function setupFetch(api: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${api}${path}`, { ...init, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS), headers: { ...headers(token), "User-Agent": "codehawk-setup", ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers }, redirect: "manual" });
}
export async function revokeUserToken(env: Env, token: string): Promise<boolean> {
  try {
    const res = await setupFetch(env.GITHUB_API_URL, "", `/applications/${env.CODEHAWK_APP_CLIENT_ID}/token`, {
      method: "DELETE", headers: { Authorization: `Basic ${btoa(`${env.CODEHAWK_APP_CLIENT_ID}:${env.CODEHAWK_APP_CLIENT_SECRET}`)}` }, body: JSON.stringify({ access_token: token }),
    });
    return res.status === 204;
  } catch { return false; }
}
