import type { Price } from "./prices.ts";
export interface Connection { type: string; secret: string; account_id?: string | undefined; gateway_id?: string | undefined; base_url?: string }
export interface Profile { connection?: string; model: string; provider?: string; reasoning_effort?: string | undefined; price?: Price }
export interface RoleSetting { profile: string; fallbacks: string[] }
export interface InferenceConfig { connections: Record<string, Connection>; profiles: Record<string, Profile & { connection: string }>; default_profile: string; roles: Record<string, RoleSetting> }
export { ROLES } from "@codehawk/shared";

export class InferenceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InferenceConfigError";
  }
}
