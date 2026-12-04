export interface S3Credentials { accessKeyId: string; secretAccessKey: string; region: string }
export interface S3Config extends S3Credentials { endpoint: string; bucket: string }
import type { BinaryLike,KeyObject } from "crypto";
import { createHash, createHmac } from "node:crypto";

/**
 * The few S3 calls the test runs need (put an object, sign a link to read it), signed with AWS Signature Version 4 and
 * no SDK, so any S3-compatible store works: R2, MinIO, RustFS, GCS in interoperability mode or AWS itself.
 */
export const WEEK_SECONDS = 7 * 24 * 60 * 60;

const sha256 = (data: BinaryLike) => createHash("sha256").update(data).digest("hex");
const hmac = (key: BinaryLike|KeyObject|NonSharedBuffer, data: BinaryLike) => createHmac("sha256", key).update(data).digest();
const encode = (text: string|number|boolean) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (path: string) => path.split("/").map(encode).join("/");

export function amzDate(date: Date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function signingKey(secret: string, day: string, region: string) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), "s3"), "aws4_request");
}

export function s3Config(env = process.env): S3Config {
  const config = {
    endpoint: env.CODEHAWK_S3_ENDPOINT,
    bucket: env.CODEHAWK_S3_BUCKET,
    region: env.CODEHAWK_S3_REGION || "auto",
    accessKeyId: env.CODEHAWK_S3_ACCESS_KEY_ID,
    secretAccessKey: env.CODEHAWK_S3_SECRET_ACCESS_KEY,
  };
  const missing = Object.entries(config).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`S3 settings missing: ${missing.join(", ")}`);
  if (!/^https?:\/\//.test(config.endpoint!)) throw new Error("CODEHAWK_S3_ENDPOINT must be an http(s) URL");
  return config as S3Config;
}

/** Path style, `<endpoint>/<bucket>/<key>`, which every S3-compatible store accepts. */
export function objectUrl({ endpoint, bucket }: Pick<S3Config, "endpoint" | "bucket">, key: string) {
  return new URL(`${endpoint.replace(/\/+$/, "")}/${encode(bucket)}/${encodePath(key)}`);
}

/** A GET link for `url` that works without credentials until it expires. */
export function presignUrl(url: URL, { accessKeyId, secretAccessKey, region }: S3Credentials, { expires = WEEK_SECONDS, now = new Date() }: { expires?: number; now?: Date } = {}) {
  const stamp = amzDate(now);
  const day = stamp.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const query: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": "host",
  };
  const canonicalQuery = Object.keys(query).sort().map((k) => `${encode(k)}=${encode(query[k]!)}`).join("&");
  const canonical = ["GET", url.pathname, canonicalQuery, `host:${url.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const signature = hmac(signingKey(secretAccessKey, day, region), toSign).toString("hex");
  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** The headers of a signed PUT of `body` to `url`. */
export function signPut(url: URL, body: string | Uint8Array, { accessKeyId, secretAccessKey, region }: S3Credentials, { contentType, now = new Date() }: { contentType?: string | undefined; now?: Date } = {}): Record<string, string> {
  const stamp = amzDate(now);
  const day = stamp.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const payload = sha256(body);
  const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payload, "x-amz-date": stamp, ...(contentType ? { "content-type": contentType } : {}) };
  const names = Object.keys(headers).sort();
  const canonical = ["PUT", url.pathname, "", names.map((n) => `${n}:${headers[n]}\n`).join(""), names.join(";"), payload].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const signature = hmac(signingKey(secretAccessKey, day, region), toSign).toString("hex");
  const { host, ...rest } = headers;
  return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

export function createStore(config: S3Config, { fetch = globalThis.fetch }: { fetch?: (url: URL, init: RequestInit) => Promise<Pick<Response, "ok" | "status">> } = {}) {
  return {
    async put(key: string, body: NonSharedBuffer, contentType?: string) {
      const url = objectUrl(config, key);
      const response = await fetch(url, { method: "PUT", headers: signPut(url, body, config, { contentType }), body });
      if (!response.ok) {
        throw new Error(`S3 PUT answered ${response.status}`);
      }
      return presignUrl(url, config);
    },
  };
}
