export type PageState = {
  repository: string;
  jobs: Record<string, string>; caps: Record<string, { value: string; noCap: boolean }>;
} & (
  | { connection: "custom" }
  | { connection?: undefined; provider: string; model: string; cloudflare?: { account_id: string; gateway_id: string; upstream: string } }
);
export function capValue(input: string, noCap: boolean): number | null | undefined {
  if (noCap) return null;
  if (!input.trim()) return undefined;
  const value = Number(input);
  return Number.isFinite(value) ? value : undefined;
}
export function requestHeaders(csrf: string) { return { "Content-Type": "application/json", "X-Codehawk-CSRF": csrf }; }
export function errorText(code: string | null): string | null {
  switch (code) {
    case "access_denied": return "Sign-in was cancelled.";
    case "login_expired": return "The sign-in took too long. Try again.";
    case "login_failed": return "Sign-in did not complete. Try again.";
    default: return null;
  }
}
export function formToRequest(state: PageState) {
  const caps = Object.fromEntries(Object.entries(state.caps).map(([job, cap]) => [job, capValue(cap.value, cap.noCap)]).filter(([, value]) => value !== undefined));
  if (state.connection === "custom") {
    const jobs = Object.fromEntries(Object.entries(state.jobs).map(([role, model]) => [role, { model: model || null }]));
    return { repository: state.repository, form: { connection: state.connection, jobs, caps } };
  }
  const jobs = Object.fromEntries(Object.entries(state.jobs).filter(([, model]) => model !== "").map(([role, model]) => [role, { model }]));
  return { repository: state.repository, form: { provider: state.provider, model: state.model, ...(state.provider === "cloudflare" ? { cloudflare: state.cloudflare } : {}), jobs, caps } };
}
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
/** Reads GitHub's setup_action query value from the App's Setup URL redirect. It is a display hint only. */
export function installState(value: string | null): "installed" | "requested" | null {
  if (value === "install" || value === "update") return "installed";
  return value === "request" ? "requested" : null;
}
export function secretSettingsUrl(repository: string): string | null {
  if (!REPOSITORY.test(repository) || repository.split("/").some((part) => part === "." || part === "..")) return null;
  return `https://github.com/${repository}/settings/secrets/actions/new`;
}
export function githubUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try { const url = new URL(value); return url.origin === "https://github.com" ? url.href : null; } catch { return null; }
}
