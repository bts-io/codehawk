import { sha256Hex } from "./crypto";

export const LOGIN_COOKIE = "__Host-codehawk-login";
export const SESSION_COOKIE = "__Host-codehawk-session";
export async function loginCallbackCookie(state: string): Promise<string> {
  return `${LOGIN_COOKIE}-${await sha256Hex(state)}`;
}
export function cookie(name: string, value: string, clear = false): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${name === SESSION_COOKIE ? "Strict" : "Lax"}; Max-Age=${clear ? 0 : name === SESSION_COOKIE ? 3600 : 600}`;
}
export function readCookie(header: string | undefined, name: string): string | null {
  const value = header?.split(";").map((p) => p.trim()).find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
