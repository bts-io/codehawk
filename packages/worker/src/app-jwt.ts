const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;
const encoder = new TextEncoder();
let cachedKey: { hash: string; key: CryptoKey } | undefined;

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function der(tag: number, value: Uint8Array): Uint8Array<ArrayBuffer> {
  const length: number[] = [];
  let remaining = value.length;
  do {
    length.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  } while (remaining > 0);
  const header = value.length < 128 ? [tag, value.length] : [tag, 0x80 | length.length, ...length];
  return concat(new Uint8Array(header), value);
}

function base64url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function importAppKey(pem: string): Promise<CryptoKey> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(pem));
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    if (cachedKey?.hash === hash) return cachedKey.key;
    const match = pem.trim().match(/^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([\s\S]+)-----END \1-----$/);
    if (!match) throw new Error();
    const base64 = match[2]!.replace(/\s/g, "");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64) || !base64) {
      throw new Error();
    }
    let bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    if (match[1] === "RSA PRIVATE KEY") {
      // PrivateKeyInfo: version 0, rsaEncryption with NULL parameters, then the PKCS#1 octets.
      const version = new Uint8Array([0x02, 0x01, 0x00]);
      const algorithm = new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
      bytes = der(0x30, concat(version, algorithm, der(0x04, bytes)));
    }
    const key = await crypto.subtle.importKey("pkcs8", bytes, RSA, false, ["sign"]);
    cachedKey = { hash, key };
    return key;
  } catch {
    throw new Error("The App private key is not valid.");
  }
}

export async function appJwt(appId: string, key: CryptoKey, now: number): Promise<string> {
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64url(encoder.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId })));
  const input = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(RSA, key, encoder.encode(input));
  return `${input}.${base64url(new Uint8Array(signature))}`;
}
