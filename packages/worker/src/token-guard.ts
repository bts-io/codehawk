import { DurableObject } from "cloudflare:workers";

type CountInput = {
  installationId: number;
  now: number;
  limit: number;
  windowSeconds: number;
};

export class TokenGuard extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS seen_jti (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`);
      ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS seen_jti_expires ON seen_jti (expires_at)`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS installation_cache (
        repository_id TEXT PRIMARY KEY, installation_id INTEGER, expires_at INTEGER NOT NULL
      )`);
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS installation_cache_installation ON installation_cache (installation_id)");
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS rate_window (
        installation_id INTEGER PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL
      )`);
    });
  }

  async claim({ jti, expiresAt, now, repositoryId }: { jti: string; expiresAt: number; now: number; repositoryId: string }): Promise<
    { ok: false; reason: "replayed" } | { ok: true; cached: number | null | undefined }
  > {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM seen_jti WHERE expires_at + 60 <= ?", now);
    if (sql.exec("SELECT jti FROM seen_jti WHERE jti = ?", jti).toArray().length) return { ok: false, reason: "replayed" };
    sql.exec("INSERT INTO seen_jti (jti, expires_at) VALUES (?, ?)", jti, expiresAt);
    sql.exec("DELETE FROM installation_cache WHERE expires_at <= ?", now);
    const row = sql.exec<{ installation_id: number | null }>("SELECT installation_id FROM installation_cache WHERE repository_id = ?", repositoryId).toArray()[0];
    return { ok: true, cached: row?.installation_id };
  }

  async remember({ repositoryId, installationId, now, cacheSeconds }: { repositoryId: string; installationId: number | null; now: number; cacheSeconds: number }): Promise<void> {
    const sql = this.ctx.storage.sql;
    if (cacheSeconds === 0) { sql.exec("DELETE FROM installation_cache WHERE repository_id = ?", repositoryId); return; }
    sql.exec(`INSERT INTO installation_cache (repository_id, installation_id, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(repository_id) DO UPDATE SET installation_id = excluded.installation_id, expires_at = excluded.expires_at`,
      repositoryId, installationId, now + (installationId === null ? 60 : cacheSeconds));
  }

  async forgetInstallation(installationId: number): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM installation_cache WHERE installation_id = ?", installationId);
  }

  async count({ installationId, now, limit, windowSeconds }: CountInput): Promise<
    { ok: true } | { ok: false; reason: "rate_limited"; retryAfter: number }
  > {
    const sql = this.ctx.storage.sql;
    const windowStart = now - (now % windowSeconds);
    sql.exec("DELETE FROM rate_window WHERE window_start < ?", windowStart - windowSeconds);
    const row = sql.exec<{ window_start: number; count: number }>(
      "SELECT window_start, count FROM rate_window WHERE installation_id = ?", installationId,
    ).toArray()[0];
    if (!row || row.window_start !== windowStart) {
      sql.exec(`INSERT INTO rate_window (installation_id, window_start, count) VALUES (?, ?, 1)
        ON CONFLICT(installation_id) DO UPDATE SET window_start = excluded.window_start, count = 1`, installationId, windowStart);
      return { ok: true };
    }
    if (row.count >= limit) {
      return { ok: false, reason: "rate_limited", retryAfter: windowStart + windowSeconds - now };
    }
    sql.exec("UPDATE rate_window SET count = count + 1 WHERE installation_id = ?", installationId);
    return { ok: true };
  }

}
