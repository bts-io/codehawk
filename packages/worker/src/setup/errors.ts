import { ERRORS } from "../errors";

export const SETUP_ERRORS = {
  service_paused: ERRORS.service_paused,
  installation_denied: ERRORS.installation_denied,
  not_configured: ERRORS.not_configured,
  not_found: [404, "Not found."],
  method_not_allowed: [405, "Method not allowed."],
  setup_not_configured: [503, "The setup page is not configured yet."],
  setup_rate_limited: [429, "Too many requests. Wait a minute and try again."],
  forbidden_origin: [403, "This request did not come from the setup page."],
  csrf_failed: [403, "This page is out of date. Reload it and try again."],
  signed_out: [401, "Your session has ended. Sign in again."],
  invalid_request: [400, "The request is not valid."],
  payload_too_large: [413, "The request is too large."],
  write_access_required: [403, "You need write access to this repository to change its settings."],
  organization_blocked: [403, "GitHub refused access to this organization for this sign-in. If it uses single sign-on, authorize your session there and sign in again."],
  not_installed: [403, "The CodeHawk App is not installed on this repository."],
  invalid_form: [400, "Some settings are not valid. Check the highlighted fields."],
  unknown_model: [400, "Pick a model from the list."],
  job_not_editable: [400, "This job's model is set in the file. Edit the file to change it."],
  same_confirm_model: [400, "Weekly confirmation must use a different model from the weekly finders."],
  invalid_settings: [400, "The resulting settings file would not be valid."],
  file_not_editable: [409, "The current settings file is not valid JSON. Fix it in the repository, then reload this page."],
  setup_branch_exists: [409, "A codehawk/setup branch exists without an open pull request. Delete the branch or open its pull request, then save again."],
  setup_branch_moved: [409, "The setup pull request changed while you were saving. Reload and try again."],
  github_error: [502, "GitHub did not respond as expected. Try again shortly."],
} as const;
export type SetupErrorCode = keyof typeof SETUP_ERRORS;
export function setupError(code: SetupErrorCode, field?: string): Response {
  const [status, message] = SETUP_ERRORS[code];
  return Response.json({ error: code, message, ...(field ? { field } : {}) }, { status, headers: code === "setup_rate_limited" ? { "Retry-After": "60" } : {} });
}
