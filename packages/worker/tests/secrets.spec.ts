import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appJwt, importAppKey } from "../src/app-jwt";
import { clearJwksCache } from "../src/oidc";
import { REQUESTED_PERMISSIONS, captureLogs, exchange, fakeGithub, fromB64url, mintOidc, nowSeconds, privateKeyChunks, REPO } from "./helpers";

beforeEach(() => clearJwksCache());
afterEach(() => vi.restoreAllMocks());

const LOG_KEYS = ["msg", "outcome", "repository_id", "installation_id", "run_id", "event_name"];

async function responseText(res: Response) {
  const headers = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return `${headers}\n${await res.text()}`;
}

function expectClean(text: string, secrets: string[]) {
  for (const chunk of privateKeyChunks()) expect(text).not.toContain(chunk);
  for (const s of secrets) if (s) expect(text).not.toContain(s);
}

describe("no secret leaves the Worker", () => {
  it("success: the issued token appears once, only in the body, and never in logs", async () => {
    const gh = fakeGithub();
    const logs = captureLogs();
    const oidc = await mintOidc();
    const res = await exchange(oidc);
    const body = await res.text();
    const token = gh.issuedTokens[0]!;
    expect(body.split(token)).toHaveLength(2);
    for (const [, v] of res.headers) expect(v).not.toContain(token);
    expectClean(body, [oidc, ...gh.appJwts]);
    for (const line of logs.text()) expectClean(line, [oidc, token, ...gh.appJwts]);
  });

  it("every exchange logs exactly one console.log line with allowed keys only", async () => {
    fakeGithub({ installed: {} });
    const logs = captureLogs();
    await exchange(await mintOidc());
    expect(logs.lines).toHaveLength(1);
    const line = logs.lines[0]!;
    expect(line.level).toBe("log");
    expect(line.args).toHaveLength(1);
    const entry = line.args[0] as Record<string, unknown>;
    expect(entry.msg).toBe("exchange");
    expect(entry.outcome).toBe("not_installed");
    for (const key of Object.keys(entry)) expect(LOG_KEYS).toContain(key);
  });

  it("the success log line has outcome issued and the ids", async () => {
    const gh = fakeGithub();
    const logs = captureLogs();
    await exchange(await mintOidc());
    expect(logs.lines[0]!.args[0]).toEqual({
      msg: "exchange",
      outcome: "issued",
      repository_id: "424242",
      installation_id: gh.installationId,
      run_id: "777000111",
      event_name: "issue_comment",
    });
  });

  it("refusals carry no token, key or GitHub response text", async () => {
    const MARKER = "GITHUB-SAID-SOMETHING-SECRET";
    const cases: [number, () => void, () => Promise<string>, Record<string, unknown>?][] = [
      [401, () => fakeGithub(), () => mintOidc({ iss: "https://evil.example" })],
      [401, () => fakeGithub(), () => mintOidc({ exp: nowSeconds() - 600, iat: nowSeconds() - 900, nbf: nowSeconds() - 900 })],
      [403, () => fakeGithub({ installed: {} }), () => mintOidc()],
      [403, () => fakeGithub(), () => mintOidc(), { repository: "octo-org/other", permissions: REQUESTED_PERMISSIONS }],
      [403, () => fakeGithub({ createToken: () => new Response(MARKER, { status: 422 }) }), () => mintOidc()],
      [403, () => fakeGithub({ pulls: { 5: "fork/widgets" } }), () => mintOidc({ event_name: "pull_request", ref: "refs/pull/5/merge" })],
    ];
    for (const [status, setup, mint, body] of cases) {
      vi.restoreAllMocks();
      clearJwksCache();
      setup();
      const logs = captureLogs();
      const oidc = await mint();
      const res = await exchange(oidc, body ?? { repository: REPO, permissions: REQUESTED_PERMISSIONS });
      expect(res.status).toBe(status);
      const text = await responseText(res);
      expectClean(text, [oidc, MARKER, "ghs_"]);
      for (const line of logs.text()) expectClean(line, [oidc, MARKER, "ghs_"]);
    }
  });

  it("not_configured does not echo the private key it failed to read", async () => {
    fakeGithub();
    const logs = captureLogs();
    const badKey = "-----BEGIN RSA PRIVATE KEY-----\nTUlJQ1hRSUJBQUtCZ1FDcWxlYWtlZGJpdHM=\n-----END RSA PRIVATE KEY-----";
    const res = await exchange(await mintOidc(), undefined, { CODEHAWK_APP_PRIVATE_KEY: badKey });
    expect(res.status).toBe(503);
    const text = await responseText(res);
    expect(text).not.toContain("TUlJQ1hRSUJBQUtCZ1FD");
    for (const line of logs.text()) expect(line).not.toContain("TUlJQ1hRSUJBQUtCZ1FD");
  });
});

describe("App JWT", () => {
  it("imports the PKCS#1 key GitHub issues and a PKCS#8 key as non-extractable RS256 signing keys", async () => {
    for (const pem of [env.CODEHAWK_APP_PRIVATE_KEY!, env.TEST_APP_PRIVATE_KEY_PKCS8]) {
      const key = await importAppKey(pem);
      expect(key.type).toBe("private");
      expect(key.extractable).toBe(false);
      expect(key.usages).toEqual(["sign"]);
      const algorithm = key.algorithm as unknown as { name: string; hash: { name: string } };
      expect(algorithm.name).toBe("RSASSA-PKCS1-v1_5");
      expect(algorithm.hash.name).toBe("SHA-256");
    }
  });

  it("refuses a PEM that is not an RSA private key", async () => {
    await expect(importAppKey("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----")).rejects.toThrow();
    await expect(importAppKey("not a pem")).rejects.toThrow();
  });

  it("refuses bad armour labels and bad base64 without echoing the PEM", async () => {
    for (const pem of [
      "-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\n%%%INVALID-BASE64%%%\n-----END PRIVATE KEY-----",
    ]) {
      const error = await importAppKey(pem).then(() => null, (error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(pem);
      expect((error as Error).message).not.toContain("INVALID-BASE64");
    }
  });

  it("signs {iat: now-60, exp: now+540, iss: appId} with header {alg: RS256, typ: JWT}", async () => {
    const key = await importAppKey(env.CODEHAWK_APP_PRIVATE_KEY!);
    const now = 1_800_000_000;
    const jwt = await appJwt("123456", key, now);
    const [h, p, s] = jwt.split(".") as [string, string, string];
    const dec = (x: string) => JSON.parse(new TextDecoder().decode(fromB64url(x)));
    expect(dec(h)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(dec(p)).toEqual({ iat: now - 60, exp: now + 540, iss: "123456" });
    const pub = await crypto.subtle.importKey(
      "jwk",
      JSON.parse(env.TEST_APP_PUBLIC_JWK),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pub, fromB64url(s), new TextEncoder().encode(`${h}.${p}`));
    expect(ok).toBe(true);
  });
});
