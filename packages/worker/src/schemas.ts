import { z } from "zod";
import { ErrorCode } from "./errors";

const repository = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/);

export const OidcClaims = z.object({
  iss: z.string(),
  aud: z.string(),
  exp: z.number().int(),
  nbf: z.number().int(),
  iat: z.number().int(),
  jti: z.string().min(1).max(128),
  repository,
  repository_id: z.string().regex(/^[1-9]\d{0,15}$/),
  repository_owner: z.string().min(1),
  run_id: z.string().regex(/^[1-9]\d{0,19}$/),
  job_workflow_ref: z.string().min(1),
  job_workflow_sha: z.string().optional(),
  event_name: z.string().min(1),
  ref: z.string().min(1),
}).refine((c) => c.repository.split("/")[0]!.toLowerCase() === c.repository_owner.toLowerCase());
export type OidcClaims = z.infer<typeof OidcClaims>;

export const TokenRequest = z.strictObject({
  repository,
  permissions: z.record(z.string(), z.enum(["read", "write", "admin"])),
});
export const TokenResponse = z.strictObject({ token: z.string(), expires_at: z.string(), repository: z.string(), app_slug: z.string() });
export const ErrorResponse = z.strictObject({ error: ErrorCode, message: z.string() });

export { EXCHANGE_ALLOWLIST } from "./workflows";
export const Releases = z.record(z.string().regex(/^v\d+\.\d+\.\d+$/), z.string().regex(/^[0-9a-f]{40}$/));
export const DeniedInstallations = z.array(z.number().int().positive());
export const WorkflowRepository = repository;
export const InstallationLifecycle = z.object({ action: z.string(), installation: z.object({ id: z.number().int().positive() }) });

export const RepositoriesRemoved = z.object({
  repositories_removed: z.array(z.object({ id: z.number().int().positive() })),
});
export const InstallationResponse = z.object({ id: z.number().int().positive(), suspended_at: z.string().nullable().optional() });
export const AccessTokenResponse = z.object({ token: z.string().min(1), expires_at: z.string() });
export const PullResponse = z.object({ head: z.object({ repo: z.object({ full_name: z.string() }).nullable() }) });

export const RELATED_LIMIT = 3;
export const CONSENT_PATH = ".github/codehawk.json";
export const CONSENT_MAX_BYTES = 64 * 1024;
export const CONSENT_ALLOW_LIMIT = 20;
export const RelatedReason = z.enum(["other_owner", "same_repository", "not_installed", "no_consent_file", "invalid_consent_file", "not_allowed", "private_to_public"]);
export type RelatedReason = z.infer<typeof RelatedReason>;
export const RelatedTokenRequest = z.strictObject({ repository, repositories: z.array(repository.refine((name) => name.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."))).min(1) });
export const RelatedTokenResponse = z.strictObject({
  token: z.string().min(1).nullable(),
  expires_at: z.string().nullable(),
  repository: z.string(),
  allowed: z.array(z.string()),
  refused: z.array(z.strictObject({ repository: z.string(), reason: RelatedReason })),
});
export const ContentFileResponse = z.object({
  type: z.literal("file"), encoding: z.literal("base64"), size: z.number().int().nonnegative(), content: z.string(),
});
export const RepositoryVisibilityResponse = z.object({ private: z.boolean() });
