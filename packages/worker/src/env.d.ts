// Bindings from wrangler.jsonc plus the secrets CI sets. Any secret may be unset at runtime: the code checks first.
interface Env {
  SETUP_QUEUE: DurableObjectNamespace<import("./setup-queue").SetupQueue>;
  CODEHAWK_APP_CLIENT_ID: string;
  SETUP_ORIGINS: string[];
  SETUP_SESSION: DurableObjectNamespace<import("./setup/session").SetupSession>;
  SETUP_IP_LIMITER: RateLimit;
  CODEHAWK_APP_CLIENT_SECRET?: string;
  CODEHAWK_SESSION_KEY?: string;
  OIDC_ISSUER: string;
  OIDC_AUDIENCE: string;
  GITHUB_API_URL: string;
  RATE_LIMIT_MAX: string;
  RATE_LIMIT_WINDOW_SECONDS: string;
  CODEHAWK_RELEASES: Record<string, string>;
  CODEHAWK_DENIED_INSTALLATIONS: number[];
  CODEHAWK_DISABLED: string;
  CODEHAWK_WORKFLOW_REPOSITORY: string;
  CODEHAWK_APP_SLUG: string;
  INSTALLATION_CACHE_SECONDS: string;
  TOKEN_IP_LIMITER: RateLimit;
  TOKEN_GUARD: DurableObjectNamespace<import("./token-guard").TokenGuard>;
  /** The App ID (numeric, as a string). */
  CODEHAWK_APP_ID?: string;
  /** The App private key, PEM, PKCS#1 as GitHub issues it or PKCS#8. */
  CODEHAWK_APP_PRIVATE_KEY?: string;
  /** The App's webhook secret. */
  CODEHAWK_WEBHOOK_SECRET?: string;
}
declare namespace Cloudflare {
  interface Env extends globalThis.Env {}
}
