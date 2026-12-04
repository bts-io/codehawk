export function setupConfigured(env: Env): boolean {
  try {
    return /^Iv[0-9A-Za-z.]{8,40}$/.test(env.CODEHAWK_APP_CLIENT_ID) && !!env.CODEHAWK_APP_CLIENT_SECRET
      && /^[A-Za-z0-9+/]{43}=$/.test(env.CODEHAWK_SESSION_KEY ?? "") && atob(env.CODEHAWK_SESSION_KEY!).length === 32
      && Array.isArray(env.SETUP_ORIGINS) && env.SETUP_ORIGINS.length > 0
      && env.SETUP_ORIGINS.every((origin) => typeof origin === "string" && origin.startsWith("https://") && new URL(origin).origin === origin);
  } catch { return false; }
}
