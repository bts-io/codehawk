import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { handle } from "../site/worker/index.ts";
import { capValue, errorText, formToRequest, githubUrl, installState, requestHeaders, secretSettingsUrl } from "../site/src/setup/form.ts";

const ORIGIN = "https://codehawk-site.example";
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; upgrade-insecure-requests";

function fakes() {
  const seen = { assets: [] as Request[], setup: [] as Request[] };
  return {
    seen,
    env: {
      ASSETS: { fetch: async (r: Request) => { seen.assets.push(r); return new Response("<html></html>", { headers: { "content-type": "text/html", "x-asset": "1" } }); } },
      SETUP: { fetch: async (r: Request) => { seen.setup.push(r); return new Response(null, { status: 302, headers: { location: "https://github.com/login/oauth/authorize", "set-cookie": "__Host-codehawk-login=x; Path=/" } }); } },
    },
  };
}

describe("site Worker", () => {
  it("forwards /setup/api/* to the setup entrypoint unchanged and returns its response as is", async () => {
    const { env, seen } = fakes();
    const request = new Request(`${ORIGIN}/setup/api/login`, { headers: { cookie: "a=b" } });
    const res = await handle(request, env);
    expect(seen.setup).toHaveLength(1);
    expect(seen.setup[0]!.url).toBe(`${ORIGIN}/setup/api/login`);
    expect(seen.setup[0]!.headers.get("cookie")).toBe("a=b");
    expect(seen.assets).toHaveLength(0);
    expect(res.status).toBe(302);
    expect(res.headers.get("set-cookie")).toContain("__Host-codehawk-login");
  });

  it("adds the page security headers to /setup/ assets", async () => {
    const { env, seen } = fakes();
    const res = await handle(new Request(`${ORIGIN}/setup/`), env);
    expect(seen.assets).toHaveLength(1);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(res.headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-asset")).toBe("1");
  });

  it("passes other paths to assets untouched", async () => {
    const { env } = fakes();
    const res = await handle(new Request(`${ORIGIN}/docs/`), env);
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  it("is wired to the named entrypoint and runs first only for /setup/*", () => {
    const config = readFileSync(new URL("../site/wrangler.jsonc", import.meta.url), "utf8");
    expect(config).toMatch(/"entrypoint":\s*"SetupApi"/);
    expect(config).toMatch(/"service":\s*"codehawk-token"/);
    expect(config).toMatch(/"run_worker_first":\s*\[\s*"\/setup\/\*"\s*\]/);
    expect(config).toMatch(/"binding":\s*"ASSETS"/);
  });
});

describe("setup page helpers", () => {
  it("sends JSON with the CSRF header", () => {
    expect(requestHeaders("tok")).toEqual({ "Content-Type": "application/json", "X-Codehawk-CSRF": "tok" });
  });

  it("maps the three sign-in errors and ignores others", () => {
    expect(errorText("access_denied")).toBe("Sign-in was cancelled.");
    expect(errorText("login_expired")).toBe("The sign-in took too long. Try again.");
    expect(errorText("login_failed")).toBe("Sign-in did not complete. Try again.");
    expect(errorText("<script>")).toBeNull();
  });

  it("reads cap inputs", () => {
    expect(capValue("", false)).toBeUndefined();
    expect(capValue("", true)).toBeNull();
    expect(capValue("2.5", false)).toBe(2.5);
    expect(capValue("abc", false)).toBeUndefined();
  });

  it("builds the save request from page state, leaving default jobs out", () => {
    expect(formToRequest({
      repository: "octo-org/widgets", provider: "openai", model: "gpt-5.6-sol",
      jobs: { pr_review: "", weekly_confirm: "gpt-5.6-luna" }, caps: { pr_review: { value: "1", noCap: false }, weekly: { value: "", noCap: true }, flows: { value: "", noCap: false } },
    })).toEqual({ repository: "octo-org/widgets", form: { provider: "openai", model: "gpt-5.6-sol", jobs: { weekly_confirm: { model: "gpt-5.6-luna" } }, caps: { pr_review: 1, weekly: null } } });
  });

  it("sends only caps and job edits when keeping the connection from the file", () => {
    expect(formToRequest({
      repository: "octo-org/widgets", connection: "custom", jobs: { pr_review: "gpt-5.6-sol", pr_reply: "" },
      caps: { pr_review: { value: "2.5", noCap: false } },
    })).toEqual({
      repository: "octo-org/widgets",
      form: { connection: "custom", jobs: { pr_review: { model: "gpt-5.6-sol" }, pr_reply: { model: null } }, caps: { pr_review: 2.5 } },
    });
  });

  it("reads the App's setup_action redirect as a hint", () => {
    expect(installState("install")).toBe("installed");
    expect(installState("update")).toBe("installed");
    expect(installState("request")).toBe("requested");
    expect(installState(null)).toBeNull();
    expect(installState("<script>")).toBeNull();
  });

  it("links only to the chosen repository's new secret page on GitHub", () => {
    expect(secretSettingsUrl("octo-org/widgets")).toBe("https://github.com/octo-org/widgets/settings/secrets/actions/new");
    expect(secretSettingsUrl("octo-org/..")).toBeNull();
    expect(secretSettingsUrl("octo-org/widgets/../../evil")).toBeNull();
    expect(secretSettingsUrl("evil.example/x")).toBeNull();
    expect(secretSettingsUrl("")).toBeNull();
  });

  it("accepts only github.com links from the API", () => {
    expect(githubUrl("https://github.com/octo-org/widgets/pull/7")).toBe("https://github.com/octo-org/widgets/pull/7");
    expect(githubUrl("https://github.com.evil.example/pull/7")).toBeNull();
    expect(githubUrl("javascript:alert(1)")).toBeNull();
    expect(githubUrl("not a url")).toBeNull();
    expect(githubUrl(null)).toBeNull();
  });

  it("uses no browser storage or cookies in the setup page code", () => {
    const dir = new URL("../site/src/setup/", import.meta.url).pathname;
    for (const name of readdirSync(dir)) {
      const source = readFileSync(join(dir, name), "utf8");
      expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
    }
  });
});
