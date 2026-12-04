import { DurableObject } from "cloudflare:workers";
import { decryptToken } from "./crypto";
import { revokeUserToken } from "./github";
type Login = { state: string; verifier: string };
export type SessionRecord = { ciphertext: string; iv: string; login: string; userId: number; csrf: string; name: string; expires_at: number; last_seen: number };
export class SetupSession extends DurableObject<Env> {
  async startLogin({ state, verifier, now }: Login & { now: number }): Promise<void> {
    await this.ctx.storage.put("login", { state, verifier, expires_at: now + 600 });
    await this.ctx.storage.setAlarm((now + 600) * 1000);
  }
  async readLogin({ now }: { now: number }): Promise<Login | null> {
    const login = await this.ctx.storage.get<Login & { expires_at: number }>("login");
    return login && now < login.expires_at ? { state: login.state, verifier: login.verifier } : null;
  }
  async takeLogin(input: { now: number }): Promise<Login | null> {
    const login = await this.readLogin(input);
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
    return login;
  }
  async create(input: Omit<SessionRecord, "expires_at" | "last_seen"> & { now: number }): Promise<void> {
    const { now, ...record } = input;
    await this.ctx.storage.put("session", { ...record, expires_at: now + 3600, last_seen: now });
    await this.ctx.storage.setAlarm((now + 3600) * 1000);
  }
  async read({ now }: { now: number }): Promise<SessionRecord | null> {
    const record = await this.ctx.storage.get<SessionRecord>("session");
    if (!record || now >= record.expires_at || now - record.last_seen > 1200) return null;
    record.last_seen = now;
    await this.ctx.storage.put("session", record);
    return record;
  }
  async countSave({ now }: { now: number }): Promise<{ ok: boolean }> {
    const count = await this.ctx.storage.get<{ start: number; count: number }>("saves");
    const next = count && now - count.start < 3600 ? { ...count, count: count.count + 1 } : { start: now, count: 1 };
    if (next.count > 10) return { ok: false };
    await this.ctx.storage.put("saves", next);
    return { ok: true };
  }
  async destroy(): Promise<SessionRecord | null> {
    const record = await this.ctx.storage.get<SessionRecord>("session");
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
    return record ?? null;
  }
  override async alarm(): Promise<void> {
    const record = await this.destroy();
    try {
      if (record) await revokeUserToken(this.env, await decryptToken(record, this.env.CODEHAWK_SESSION_KEY!, record.name));
    } catch { /* Token material is never logged. */ }
    console.log({ msg: "setup", route: "alarm", outcome: "expired" });
  }
}
