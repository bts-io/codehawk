import { DurableObject } from "cloudflare:workers";
import { appJwt, importAppKey } from "./app-jwt";
import { revokeToken } from "./github";
import { AccessTokenResponse } from "./schemas";
import { githubLimit, retryWait, setupReadiness, setupRepository, setupRequest, validRepository } from "./setup-install";
import type { SetupOutcome } from "./setup-install";

export const SETUP_FIRST_DELAY_SECONDS = 5;
export const SETUP_INTERVAL_SECONDS = 60;
export const SETUP_MAX_ATTEMPTS = 5;
export const SETUP_RETRY_BASE_SECONDS = 60;
export const SETUP_DEFER_SECONDS = 300;
export const SETUP_JOB_TTL_SECONDS = 604_800;
export const SETUP_DELIVERY_TTL_SECONDS = 2_592_000;
export const SETUP_COOLDOWN_SECONDS = 86_400;
export const SETUP_MAX_PER_INSTALLATION = 2000;
export const SETUP_MAX_PENDING = 10_000;
export const SETUP_SWEEP_SECONDS = 3600;
export type EnqueueResult = { duplicate: boolean; queued: number; skipped: Record<string, number> };
type Repository = { id: number; fullName: string };
type Job = { repository_id: number; installation_id: number; full_name: string; enqueued_at: number; next_at: number; attempts: number };
type List = { installation_id: number; page: number; enqueued_at: number; next_at: number; attempts: number; sweep: number; generation: string };
class DiscoveryFailure extends Error {
  constructor(readonly wait?: number, readonly terminal = false) { super("Discovery failed"); }
}

export class SetupQueue extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec("CREATE TABLE IF NOT EXISTS setup_deliveries (delivery TEXT PRIMARY KEY, received_at INTEGER NOT NULL)");
      sql.exec("CREATE TABLE IF NOT EXISTS setup_jobs (repository_id INTEGER PRIMARY KEY, installation_id INTEGER NOT NULL, full_name TEXT NOT NULL, enqueued_at INTEGER NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)");
      sql.exec("CREATE INDEX IF NOT EXISTS setup_jobs_installation ON setup_jobs (installation_id)");
      sql.exec("CREATE TABLE IF NOT EXISTS setup_done (repository_id INTEGER PRIMARY KEY, finished_at INTEGER NOT NULL)");
      sql.exec("CREATE TABLE IF NOT EXISTS setup_installations (installation_id INTEGER PRIMARY KEY, last_served_at INTEGER NOT NULL)");
      sql.exec("CREATE TABLE IF NOT EXISTS setup_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
      sql.exec("CREATE TABLE IF NOT EXISTS setup_lists (installation_id INTEGER PRIMARY KEY, page INTEGER NOT NULL DEFAULT 1, enqueued_at INTEGER NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sweep INTEGER NOT NULL DEFAULT 0, generation TEXT NOT NULL)");
      // Only ids survive the cooldown. The hourly safety net must never replay an outcome.
      sql.exec("CREATE TABLE IF NOT EXISTS setup_history (repository_id INTEGER PRIMARY KEY)");
      sql.exec("CREATE TABLE IF NOT EXISTS setup_removed (installation_id INTEGER NOT NULL, repository_id INTEGER NOT NULL, PRIMARY KEY (installation_id, repository_id))");
      const now = Math.floor(Date.now() / 1000);
      sql.exec("INSERT OR IGNORE INTO setup_state (key, value) VALUES ('sweep_at', ?)", now + SETUP_SWEEP_SECONDS);
      if (await ctx.storage.getAlarm() === null) await ctx.storage.setAlarm((now + SETUP_SWEEP_SECONDS) * 1000);
    });
  }
  private get sql() { return this.ctx.storage.sql; }
  private value(key: string, fallback = 0): number {
    return this.sql.exec<{ value: number }>("SELECT value FROM setup_state WHERE key = ?", key).toArray()[0]?.value ?? fallback;
  }
  private set(key: string, value: number) { this.sql.exec("INSERT OR REPLACE INTO setup_state (key, value) VALUES (?, ?)", key, value); }
  private serve(installationId: number, now: number) {
    this.sql.exec("INSERT OR REPLACE INTO setup_installations (installation_id, last_served_at) VALUES (?, ?)", installationId, now);
  }
  private insert(installationId: number, repositories: Repository[], now: number, sweep: boolean): EnqueueResult {
    const result: EnqueueResult = { duplicate: false, queued: 0, skipped: {} };
    let total = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM setup_jobs").one().n;
    let count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM setup_jobs WHERE installation_id = ?", installationId).one().n;
    for (const repository of repositories) {
      let reason: string | undefined;
      if (!validRepository(repository.fullName)) reason = "invalid_name";
      else if (this.sql.exec("SELECT 1 FROM setup_jobs WHERE repository_id = ?", repository.id).toArray().length) reason = "already_queued";
      else if (this.sql.exec("SELECT 1 FROM setup_done WHERE repository_id = ? AND finished_at > ?", repository.id, now - SETUP_COOLDOWN_SECONDS).toArray().length) reason = "cooldown";
      else if (sweep && this.sql.exec("SELECT 1 FROM setup_history WHERE repository_id = ?", repository.id).toArray().length) reason = "handled";
      else if (this.sql.exec("SELECT 1 FROM setup_removed WHERE installation_id = ? AND repository_id = ?", installationId, repository.id).toArray().length) reason = "removed";
      else if (count >= SETUP_MAX_PER_INSTALLATION) reason = "installation_limit";
      else if (total >= SETUP_MAX_PENDING) reason = "queue_full";
      if (reason) result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
      else {
        this.sql.exec("INSERT INTO setup_jobs (repository_id, installation_id, full_name, enqueued_at, next_at) VALUES (?, ?, ?, ?, ?)", repository.id, installationId, repository.fullName, now, now);
        count++; total++; result.queued++;
      }
    }
    return result;
  }
  private addList(installationId: number, now: number, sweep: boolean): boolean {
    if (this.sql.exec("SELECT 1 FROM setup_lists WHERE installation_id = ?", installationId).toArray().length) return false;
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM setup_lists").one().n >= SETUP_MAX_PENDING) return false;
    this.sql.exec("INSERT INTO setup_lists (installation_id, enqueued_at, next_at, sweep, generation) VALUES (?, ?, ?, ?, ?)", installationId, now, now, sweep ? 1 : 0, crypto.randomUUID());
    return true;
  }
  async enqueue({ delivery, installationId, now }: { delivery: string; installationId: number; now: number }): Promise<EnqueueResult> {
    const result = this.ctx.storage.transactionSync((): EnqueueResult => {
      if (this.sql.exec("SELECT 1 FROM setup_deliveries WHERE delivery = ?", delivery).toArray().length) return { duplicate: true, queued: 0, skipped: {} };
      this.sql.exec("INSERT INTO setup_deliveries (delivery, received_at) VALUES (?, ?)", delivery, now);
      this.sql.exec("DELETE FROM setup_deliveries WHERE received_at < ?", now - SETUP_DELIVERY_TTL_SECONDS);
      this.sql.exec("DELETE FROM setup_done WHERE finished_at <= ?", now - SETUP_COOLDOWN_SECONDS);
      // A new signed addition permits a previously removed repository to be discovered again.
      this.sql.exec("DELETE FROM setup_removed WHERE installation_id = ?", installationId);
      const queued = this.addList(installationId, now, false);
      // A webhook must not inherit the sweep's permanent outcome filter.
      this.sql.exec("UPDATE setup_lists SET sweep = 0 WHERE installation_id = ?", installationId);
      return { duplicate: false, queued: queued ? 1 : 0, skipped: queued ? {} : { already_queued: 1 } };
    });
    if (!result.duplicate && result.queued) {
      const alarm = await this.ctx.storage.getAlarm();
      const next = Math.max(now + SETUP_FIRST_DELAY_SECONDS, this.value("last_run_at") + SETUP_INTERVAL_SECONDS) * 1000;
      if (alarm === null || alarm > next) await this.ctx.storage.setAlarm(next);
    }
    return result;
  }
  async cancel({ installationId, repositoryIds }: { installationId: number; repositoryIds?: number[] }): Promise<number> {
    return this.ctx.storage.transactionSync(() => {
      if (repositoryIds) {
        let count = 0;
        for (const id of repositoryIds) {
          this.sql.exec("INSERT OR IGNORE INTO setup_removed (installation_id, repository_id) VALUES (?, ?)", installationId, id);
          count += this.sql.exec("DELETE FROM setup_jobs WHERE installation_id = ? AND repository_id = ?", installationId, id).rowsWritten;
        }
        return count;
      }
      this.sql.exec("DELETE FROM setup_lists WHERE installation_id = ?", installationId);
      this.sql.exec("DELETE FROM setup_removed WHERE installation_id = ?", installationId);
      return this.sql.exec("DELETE FROM setup_jobs WHERE installation_id = ?", installationId).rowsWritten;
    });
  }
  // Cron only bootstraps the global object. Discovery itself always runs in its alarm.
  async startSweep(now: number): Promise<void> {
    this.set("sweep_at", Math.min(this.value("sweep_at", now), now));
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > now * 1000) await this.ctx.storage.setAlarm(now * 1000);
  }
  private finish(job: Job, outcome: SetupOutcome | "gave_up" | "expired", now: number) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM setup_jobs WHERE repository_id = ?", job.repository_id);
      this.sql.exec("INSERT OR REPLACE INTO setup_done (repository_id, finished_at) VALUES (?, ?)", job.repository_id, now);
      this.sql.exec("INSERT OR IGNORE INTO setup_history (repository_id) VALUES (?)", job.repository_id);
    });
    console.log({ msg: "setup", outcome, installation_id: job.installation_id, repository_id: job.repository_id });
  }
  private async checked(token: string, path: string, now: number, attempts: number, method = "GET", body?: unknown): Promise<Response> {
    const response = await setupRequest(this.env, token, path, method, body);
    const limit = githubLimit(response, now, attempts);
    if (limit) throw new DiscoveryFailure(limit.retryAfter);
    if ([403, 404].includes(response.status)) throw new DiscoveryFailure(undefined, true);
    if (response.status !== (method === "POST" ? 201 : 200)) throw new DiscoveryFailure();
    return response;
  }
  private async discover(now: number): Promise<boolean> {
    const ready = setupReadiness(this.env);
    if (!ready.ok) return false;
    const sweepPage = this.value("sweep_page");
    const sweepAt = this.value("sweep_at", now + SETUP_SWEEP_SECONDS);
    if (sweepPage || sweepAt <= now) {
      const page = sweepPage || 1;
      try {
        const jwt = await appJwt(this.env.CODEHAWK_APP_ID!, await importAppKey(this.env.CODEHAWK_APP_PRIVATE_KEY!), now);
        const response = await this.checked(jwt, `/app/installations?per_page=100&page=${page}`, now, this.value("sweep_attempts"));
        const data = await response.json<{ id: number; suspended_at?: string | null }[]>();
        if (!Array.isArray(data) || data.length > 100 || data.some((i) => !Number.isSafeInteger(i.id) || i.id <= 0)) throw new DiscoveryFailure();
        this.ctx.storage.transactionSync(() => {
          for (const installation of data) if (!installation.suspended_at && !ready.denied.includes(installation.id)) this.addList(installation.id, now, true);
          this.set("sweep_page", data.length === 100 ? page + 1 : 0);
          if (data.length < 100) this.set("sweep_at", now + SETUP_SWEEP_SECONDS);
          this.set("sweep_attempts", 0);
        });
      } catch (error) {
        const attempts = this.value("sweep_attempts") + 1;
        this.set("sweep_attempts", attempts);
        this.set("blocked_until", now + retryWait(error instanceof DiscoveryFailure ? error.wait : undefined, Math.min(attempts - 1, 6)));
        console.log({ msg: "setup", outcome: "error" });
      }
      return true;
    }
    const list = this.sql.exec<List>("SELECT l.* FROM setup_lists l LEFT JOIN setup_installations i ON i.installation_id = l.installation_id WHERE l.next_at <= ? ORDER BY COALESCE(i.last_served_at, 0), l.enqueued_at, l.installation_id LIMIT 1", now).toArray()[0];
    if (!list) return false;
    if (ready.denied.includes(list.installation_id)) { this.sql.exec("DELETE FROM setup_lists WHERE installation_id = ?", list.installation_id); return true; }
    try {
      const jwt = await appJwt(this.env.CODEHAWK_APP_ID!, await importAppKey(this.env.CODEHAWK_APP_PRIVATE_KEY!), now);
      const minted = AccessTokenResponse.safeParse(await (await this.checked(jwt, `/app/installations/${list.installation_id}/access_tokens`, now, list.attempts, "POST", { permissions: { metadata: "read" } })).json());
      if (!minted.success) throw new DiscoveryFailure();
      try {
        const response = await this.checked(minted.data.token, `/installation/repositories?per_page=100&page=${list.page}`, now, list.attempts);
        const data = await response.json<{ repositories: { id: number; full_name: string }[] }>();
        if (!Array.isArray(data.repositories) || data.repositories.length > 100 || data.repositories.some((r) => !Number.isSafeInteger(r.id) || r.id <= 0 || typeof r.full_name !== "string")) throw new DiscoveryFailure();
        this.ctx.storage.transactionSync(() => {
          if (!this.sql.exec("SELECT 1 FROM setup_lists WHERE installation_id = ? AND generation = ?", list.installation_id, list.generation).toArray().length) return;
          this.insert(list.installation_id, data.repositories.map((r) => ({ id: r.id, fullName: r.full_name })), now, Boolean(list.sweep));
          if (data.repositories.length === 100) this.sql.exec("UPDATE setup_lists SET page = page + 1, attempts = 0, next_at = ? WHERE installation_id = ?", now, list.installation_id);
          else this.sql.exec("DELETE FROM setup_lists WHERE installation_id = ?", list.installation_id);
        });
      } finally { await revokeToken(this.env, minted.data.token); }
    } catch (error) {
      if (error instanceof DiscoveryFailure && error.wait !== undefined) this.set("blocked_until", now + error.wait);
      if ((error instanceof DiscoveryFailure && error.terminal) || list.attempts + 1 >= SETUP_MAX_ATTEMPTS) this.sql.exec("DELETE FROM setup_lists WHERE installation_id = ? AND generation = ?", list.installation_id, list.generation);
      else this.sql.exec("UPDATE setup_lists SET attempts = attempts + 1, next_at = ? WHERE installation_id = ? AND generation = ?", now + retryWait(error instanceof DiscoveryFailure ? error.wait : undefined, list.attempts), list.installation_id, list.generation);
      console.log({ msg: "setup", outcome: "error" });
    }
    this.serve(list.installation_id, now);
    return true;
  }
  private async schedule(now: number) {
    const jobs = this.sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM setup_jobs").one().at;
    const lists = this.sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM setup_lists").one().at;
    const sweep = this.value("sweep_page") ? now : this.value("sweep_at", now + SETUP_SWEEP_SECONDS);
    await this.ctx.storage.setAlarm(Math.max(now + SETUP_INTERVAL_SECONDS, this.value("blocked_until"), Math.min(jobs ?? Infinity, lists ?? Infinity, sweep)) * 1000);
  }
  override async alarm(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    try {
      this.sql.exec("DELETE FROM setup_deliveries WHERE received_at < ?", now - SETUP_DELIVERY_TTL_SECONDS);
      this.sql.exec("DELETE FROM setup_done WHERE finished_at <= ?", now - SETUP_COOLDOWN_SECONDS);
      const expired = this.sql.exec<Job>("SELECT * FROM setup_jobs WHERE enqueued_at <= ?", now - SETUP_JOB_TTL_SECONDS).toArray();
      for (const job of expired) this.finish(job, "expired", now);
      this.sql.exec("DELETE FROM setup_lists WHERE enqueued_at <= ?", now - SETUP_JOB_TTL_SECONDS);
      if (!setupReadiness(this.env).ok) { await this.ctx.storage.setAlarm((now + SETUP_DEFER_SECONDS) * 1000); return; }
      if (this.value("blocked_until") > now) { await this.ctx.storage.setAlarm(this.value("blocked_until") * 1000); return; }
      if (this.value("last_run_at") > now - SETUP_INTERVAL_SECONDS) { await this.schedule(now); return; }
      // Bound discovery bursts so a large installation sweep cannot starve writes.
      const pending = this.sql.exec("SELECT 1 FROM setup_jobs WHERE next_at <= ? LIMIT 1", now).toArray().length;
      if ((!pending || this.value("discovery_runs") < 3) && await this.discover(now)) {
        this.set("last_run_at", now);
        this.set("discovery_runs", this.value("discovery_runs") + 1);
        await this.schedule(now); return;
      }
      const job = this.sql.exec<Job>("SELECT j.* FROM setup_jobs j LEFT JOIN setup_installations i ON i.installation_id = j.installation_id WHERE j.next_at <= ? ORDER BY COALESCE(i.last_served_at, 0), j.enqueued_at, j.repository_id LIMIT 1", now).toArray()[0];
      if (job) {
        const result = await setupRepository(this.env, { installationId: job.installation_id, repositoryId: job.repository_id, fullName: job.full_name, attempts: job.attempts }, now);
        this.serve(job.installation_id, now);
        this.set("last_run_at", now);
        this.set("discovery_runs", 0);
        if (result.outcome === "retry" || result.outcome === "rate_limited") {
          const wait = result.outcome === "retry" ? SETUP_RETRY_BASE_SECONDS * 2 ** job.attempts : retryWait(result.retryAfter, job.attempts);
          if (result.outcome === "rate_limited") this.set("blocked_until", now + wait);
          if (job.attempts + 1 >= SETUP_MAX_ATTEMPTS) this.finish(job, "gave_up", now);
          else {
            this.sql.exec("UPDATE setup_jobs SET attempts = attempts + 1, next_at = ? WHERE repository_id = ?", now + wait, job.repository_id);
            console.log({ msg: "setup", outcome: result.outcome, installation_id: job.installation_id, repository_id: job.repository_id });
          }
        } else this.finish(job, result.outcome, now);
      }
      await this.schedule(now);
    } catch {
      console.log({ msg: "setup", outcome: "error" });
      try { await this.ctx.storage.setAlarm((now + SETUP_INTERVAL_SECONDS) * 1000); } catch { /* A failing store must not escape the alarm boundary. */ }
    }
  }
}
