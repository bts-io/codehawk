import { test } from "vitest";
import assert from "node:assert/strict";
import { createStore, objectUrl, presignUrl, s3Config, signPut } from "./flows-s3.ts";

const creds = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1" };

test("a presigned GET matches AWS's own worked example", () => {
  const url = presignUrl(new URL("https://examplebucket.s3.amazonaws.com/test.txt"), creds, { expires: 86400, now: new Date("2013-05-24T00:00:00Z") });
  assert.match(url, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
  assert.match(url, /X-Amz-Expires=86400/);
});

test("object URLs are path style with every key segment encoded", () => {
  assert.equal(objectUrl({ endpoint: "https://acc.r2.cloudflarestorage.com/", bucket: "rec" }, "org/repo/pr-1/a b.webm").href,
    "https://acc.r2.cloudflarestorage.com/rec/org/repo/pr-1/a%20b.webm");
});

test("a PUT is signed over its body hash and content type", () => {
  const headers = signPut(new URL("https://s3.example/b/k"), Buffer.from("hi"), creds, { contentType: "video/webm", now: new Date("2026-01-02T03:04:05Z") });
  assert.equal(headers["x-amz-date"], "20260102T030405Z");
  assert.equal(headers["x-amz-content-sha256"], "8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4");
  assert.match(headers.authorization!, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20260102\/us-east-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
});

test("the store puts the object and hands back a week-long signed link, and never reports a refused PUT response body", async () => {
  const calls = [] as unknown[];
  const store = createStore({ endpoint: "https://s3.example", bucket: "b", ...creds }, {
    fetch: async (url, init) => (calls.push([String(url), init.method]), { ok: calls.length === 1, status: 403, text: async () => "denied" }),
  });
  const link = await store.put("k/v.webm", Buffer.from("x"), "video/webm");
  assert.deepEqual(calls[0], ["https://s3.example/b/k/v.webm", "PUT"]);
  assert.match(link, /^https:\/\/s3\.example\/b\/k\/v\.webm\?X-Amz-Algorithm=.*X-Amz-Expires=604800/);
  await assert.rejects(store.put("k/2", Buffer.from("x")), (error) => {
    assert.match((error as Error).message, /S3 PUT answered 403/);
    assert.doesNotMatch((error as Error).message, /denied/);
    return true;
  });
});

test("S3 settings come from the environment and name what is missing", () => {
  assert.throws(() => s3Config({ CODEHAWK_S3_ENDPOINT: "https://x" }), /bucket, accessKeyId, secretAccessKey/);
  assert.equal(s3Config({ CODEHAWK_S3_ENDPOINT: "https://x", CODEHAWK_S3_BUCKET: "b", CODEHAWK_S3_ACCESS_KEY_ID: "a", CODEHAWK_S3_SECRET_ACCESS_KEY: "s" }).region, "auto");
});
