import { fileURLToPath } from "node:url";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// A throwaway App key, made fresh for every run. GitHub hands out PKCS#1 PEM ("BEGIN RSA PRIVATE KEY"), so that is
// what the Worker gets. The tests verify App JWTs with the public half and look for the private key in every output.
const app = generateKeyPairSync("rsa", { modulusLength: 2048 });
const CODEHAWK_APP_PRIVATE_KEY = app.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const TEST_APP_PRIVATE_KEY_PKCS8 = app.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const TEST_APP_PUBLIC_JWK = JSON.stringify(app.publicKey.export({ format: "jwk" }));

// Generate the OIDC fixture keys once per run. Spec files only import them.
const oidc = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rogue = generateKeyPairSync("rsa", { modulusLength: 2048 });

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [
    cloudflareTest({
      wrangler: { configPath: fileURLToPath(new URL("./wrangler.jsonc", import.meta.url)) },
      main: fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      miniflare: {
        bindings: {
          CODEHAWK_APP_CLIENT_SECRET: "test-client-secret",
          CODEHAWK_SESSION_KEY: randomBytes(32).toString("base64"),
          SETUP_ORIGINS: ["https://codehawk-site.example"],
          CODEHAWK_APP_ID: "123456",
          CODEHAWK_APP_PRIVATE_KEY,
          CODEHAWK_WEBHOOK_SECRET: "test-webhook-secret",
          TEST_APP_PRIVATE_KEY_PKCS8,
          TEST_APP_PUBLIC_JWK,
          TEST_OIDC_PRIVATE_KEY: oidc.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
          TEST_OIDC_PUBLIC_JWK: JSON.stringify(oidc.publicKey.export({ format: "jwk" })),
          TEST_OIDC_ROGUE_PRIVATE_KEY: rogue.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
          // Contract 14: one trusted test release, and no installation cache so tests never share cached ids.
          CODEHAWK_RELEASES: { "v1.0.0": "0123456789abcdef0123456789abcdef01234567" },
          INSTALLATION_CACHE_SECONDS: "0",
        },
      },
    }),
  ],
  test: {
    name: "worker",
    testTimeout: 20_000,
    include: ["tests/**/*.spec.ts"],
  },
});
