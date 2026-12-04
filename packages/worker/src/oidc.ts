import { GITHUB_TIMEOUT_MS } from "./github";
import { OidcClaims } from "./schemas";

export const CLOCK_LEEWAY_SECONDS = 60;
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;
let cache: { url: string; keys: Map<string, CryptoKey>; fetchedAt: number } | undefined;

export function clearJwksCache(): void {
  cache = undefined;
}

function decode(part: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error();
  return Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function keyFor(kid: string, env: Env, now: number): Promise<CryptoKey | undefined> {
  const url = `${env.OIDC_ISSUER}/.well-known/jwks`;
  if (cache?.url === url && now - cache.fetchedAt < 600) {
    const key = cache.keys.get(kid);
    if (key || now - cache.fetchedAt <= 60) return key;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
  if (!response.ok) return undefined;
  const body: unknown = await response.json();
  if (!object(body) || !Array.isArray(body.keys)) return undefined;
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys) {
    if (!object(jwk) || jwk.kty !== "RSA" || typeof jwk.kid !== "string" || !jwk.kid) continue;
    try {
      keys.set(jwk.kid, await crypto.subtle.importKey("jwk", { ...jwk, kty: "RSA" }, RSA, false, ["verify"]));
    } catch {
      // A malformed key does not discard other valid RSA keys in the same set.
    }
  }
  cache = { url, keys, fetchedAt: now };
  return keys.get(kid);
}

type Verification = { ok: true; claims: OidcClaims } | {
  ok: false;
  error: "invalid_token" | "token_expired" | "token_not_yet_valid" | "invalid_claims";
};

export async function verifyOidc(jwt: string, env: Env, now: number): Promise<Verification> {
  const invalid = { ok: false, error: "invalid_token" } as const;
  try {
    const parts = jwt.split(".");
    if (parts.length !== 3) return invalid;
    const [h, p, s] = parts as [string, string, string];
    const header: unknown = JSON.parse(new TextDecoder().decode(decode(h)));
    const payload: unknown = JSON.parse(new TextDecoder().decode(decode(p)));
    const signature = decode(s);
    if (!object(header) || !object(payload) || header.alg !== "RS256" || typeof header.kid !== "string") return invalid;
    const key = await keyFor(header.kid, env, now);
    if (!key || !await crypto.subtle.verify(RSA, key, signature, new TextEncoder().encode(`${h}.${p}`))) return invalid;
    if (payload.iss !== env.OIDC_ISSUER || payload.aud !== env.OIDC_AUDIENCE) return invalid;
    const result = OidcClaims.safeParse(payload);
    if (!result.success) return { ok: false, error: "invalid_claims" };
    const claims = result.data;
    if (claims.exp + CLOCK_LEEWAY_SECONDS <= now) return { ok: false, error: "token_expired" };
    if (claims.nbf - CLOCK_LEEWAY_SECONDS > now || claims.iat - CLOCK_LEEWAY_SECONDS > now) {
      return { ok: false, error: "token_not_yet_valid" };
    }
    return { ok: true, claims };
  } catch {
    return invalid;
  }
}
