import { DeniedInstallations, Releases, WorkflowRepository } from "./schemas";
import { TRUSTED_WORKFLOW_REPOSITORY } from "./workflows";

export function configuration(env: Env) {
  const denied = DeniedInstallations.safeParse(env.CODEHAWK_DENIED_INSTALLATIONS);
  const releases = Releases.safeParse(env.CODEHAWK_RELEASES);
  const repository = WorkflowRepository.safeParse(env.CODEHAWK_WORKFLOW_REPOSITORY ?? TRUSTED_WORKFLOW_REPOSITORY);
  if (!env.CODEHAWK_APP_ID || !/^\d+$/.test(env.CODEHAWK_APP_ID) || !env.CODEHAWK_APP_PRIVATE_KEY || !denied.success || !releases.success || !repository.success) return null;
  return { denied: denied.data, releases: releases.data, repository: repository.data };
}

