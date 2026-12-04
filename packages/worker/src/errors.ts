import { z } from "zod";

export const ERRORS = {
  missing_token: [401, "Send the GitHub Actions OIDC token as a Bearer token."],
  invalid_token: [401, "The OIDC token is not valid."],
  token_expired: [401, "The OIDC token has expired."],
  token_not_yet_valid: [401, "The OIDC token is not valid yet."],
  invalid_claims: [401, "The OIDC token is missing claims Code Hawk needs."],
  invalid_request: [400, "The request body is not valid."],
  payload_too_large: [413, "The request body is too large."],
  repository_mismatch: [403, "A token is only issued for the repository the workflow runs in."],
  event_not_allowed: [403, "Tokens are not issued to pull_request_target workflows."],
  fork_pull_request: [403, "Tokens are not issued to pull requests from forks."],
  not_installed: [403, "The Code Hawk App is not installed on this repository."],
  replayed_token: [409, "This OIDC token has already been used."],
  rate_limited: [429, "Too many token requests for this installation. Try again shortly."],
  github_error: [502, "GitHub did not issue a token. Try again shortly."],
  not_configured: [503, "The token service is not configured."],
  invalid_signature: [401, "Webhook signature does not match."],
  hook_failed: [500, "The webhook could not be processed."],
  not_found: [404, "Not found."],
  permission_not_allowed: [403, "Requested permission is not allowed."],
  pull_requests_permission_required: [400, "Pull request events need pull_requests read or write."],
  permissions_required: [400, "Request a permissions object."],
  workflow_not_allowed: [403, "Tokens are issued only to Code Hawk's own reusable workflows at a release."],
  workflow_event_not_allowed: [403, "This Code Hawk workflow does not receive tokens for this event."],
  installation_denied: [403, "This installation may not use the hosted token service."],
  ip_rate_limited: [429, "Too many token requests from this address. Try again shortly."],
  permission_not_granted: [403, "The App installation has not granted the requested permissions. An owner must accept the App's permissions."],
  service_paused: [503, "The token service is paused. Try again later."],
  too_many_repositories: [400, "Request related context for at most 3 repositories."],
} as const;

export type ErrorCode = keyof typeof ERRORS;
export const ErrorCode = z.enum(Object.keys(ERRORS) as [ErrorCode, ...ErrorCode[]]);

export function errorResponse(error: ErrorCode, headers: NonNullable<RequestInit["headers"]> = {}): Response {
  const [status, message] = ERRORS[error];
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  return Response.json({ error, message }, { status, headers: responseHeaders });
}
