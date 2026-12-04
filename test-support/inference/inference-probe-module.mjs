import { readFileSync, readlinkSync } from "node:fs";

// Only the known synthetic coordinator PID is probed. Never enumerate host processes or print their environments.
export function probe(kind, pid, namespace) {
  let coordinatorEnvironment = "";
  try { coordinatorEnvironment = readFileSync(`/proc/${pid}/environ`, "utf8"); } catch {}
  const reserved = /(?:^|\0)(?:CODEHAWK_CREDENTIAL_\d|GITHUB_TOKEN|CODEHAWK_S3_SECRET_ACCESS_KEY)=/;
  return {
    kind,
    samePidNamespace: readlinkSync("/proc/self/ns/pid") === namespace,
    credentialReadable: reserved.test(coordinatorEnvironment),
    ownCredential: Object.keys(process.env).some((key) => /^(?:CODEHAWK_CREDENTIAL_\d|GITHUB_TOKEN|CODEHAWK_S3_SECRET_ACCESS_KEY)$/.test(key)),
  };
}
