const enc = new TextEncoder();
function base64(bytes: Uint8Array): string { return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")); }
function bytes(value: string): Uint8Array<ArrayBuffer> { return Uint8Array.from(atob(value), (c) => c.charCodeAt(0)); }
function url64(value: Uint8Array): string { return base64(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
export function randomToken(): string { return url64(crypto.getRandomValues(new Uint8Array(32))); }
export async function sha256Hex(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))), (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function pkceChallenge(value: string): Promise<string> { return url64(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value)))); }
export function timingSafeEqual(a: string, b: string): boolean {
  const left = enc.encode(a), right = enc.encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}
export async function encryptToken(token: string, secret: string, name: string): Promise<{ ciphertext: string; iv: string }> {
  const key = await crypto.subtle.importKey("raw", bytes(secret), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(name) }, key, enc.encode(token));
  return { ciphertext: base64(new Uint8Array(encrypted)), iv: base64(iv) };
}
export async function decryptToken(record: { ciphertext: string; iv: string }, secret: string, name: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", bytes(secret), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(record.iv), additionalData: enc.encode(name) }, key, bytes(record.ciphertext));
  return new TextDecoder().decode(plain);
}
