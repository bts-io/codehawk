import { test, expect, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { main } from "./flows.ts";
import { writeFlowReport, reportFlows } from "./flows-report.ts";

test("run reports carry only the comment and media list to the posting job", async () => {
  const dir = await mkdtemp(join(tmpdir(), "flows-stage-"));
  try {
    await writeFlowReport(dir, { body: "<!-- codehawk:flows -->\nA result", media: ["https://media.example.test/video.webm"] });
    expect(JSON.parse(await readFile(join(dir, "report.json"), "utf8"))).toEqual({ body: "<!-- codehawk:flows -->\nA result", media: ["https://media.example.test/video.webm"] });
    const calls: unknown[] = [];
    await reportFlows(dir, async (body) => { calls.push(body); });
    expect(calls).toEqual(["<!-- codehawk:flows -->\nA result"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("report refuses malformed report artifacts before posting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "flows-stage-"));
  try {
    const calls: string[] = [];
    await expect(reportFlows(dir, async (body) => { calls.push(body); })).rejects.toThrow();
    expect(calls).toEqual([]);
    await writeFile(join(dir, "report.json"), JSON.stringify({ body: 1, media: [] }));
    await expect(reportFlows(dir, async (body) => { calls.push(body); })).rejects.toThrow();
    expect(calls).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("report stage posts from the artifact without application, inference, storage or checkout settings", async () => {
  const temp = await mkdtemp(join(tmpdir(), "flows-report-main-"));
  const requests: { url: string; method: string; body: unknown }[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    requests.push({ url: String(url), method: init?.method || "GET", body: init?.body });
    return Response.json(init?.method === "POST" ? { id: 42 } : []);
  });
  try {
    await writeFlowReport(join(temp, "codehawk-flows"), { body: "A flow result", media: [] });
    expect(await main([], { CODEHAWK_FLOWS_STAGE: "report", RUNNER_TEMP: temp, GITHUB_REPOSITORY: "owner/repo", PR_NUMBER: "42", CODEHAWK_BOT_LOGIN: "codehawk-app[bot]", GITHUB_TOKEN: "fixture-token" }, () => {})).toBe(0);
    expect(requests.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: "https://api.github.com/repos/owner/repo/issues/42/comments?per_page=100&page=1", method: "GET" },
      { url: "https://api.github.com/repos/owner/repo/issues/42/comments", method: "POST" },
    ]);
    expect(JSON.parse(String(requests[1]!.body))).toEqual({ body: "A flow result" });
  } finally { fetch.mockRestore(); await rm(temp, { recursive: true, force: true }); }
});

test("container run reads default-branch settings without a bot login and leaves posting to the report stage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "flows-run-settings-"));
  const previous = process.cwd();
  const requests: string[] = [];
  const comments: string[] = [];
  const github = {
    async request(_method: string, path: string) {
      requests.push(path);
      if (path === "/repos/owner/repo") return { data: { default_branch: "main" }, status: 200 };
      if (path.startsWith("/repos/owner/repo/contents/.github/codehawk.json")) {
        expect(path).toContain("ref=main");
        return { data: { content: Buffer.from(JSON.stringify({ provider: "openai", model: "fixture-model" })).toString("base64") }, status: 200 };
      }
      if (path.startsWith("/repos/owner/repo/pulls/42/files") || path.startsWith("/repos/owner/repo/issues/42/comments")) return { data: [], status: 200 };
      throw new Error(`unexpected path ${path}`);
    },
    async comment(_number: number, body: string) { comments.push(body); return { id: 1, url: "https://example.test/comment/1" }; },
  };
  try {
    process.chdir(dir);
    await writeFile("flows.json", JSON.stringify({
      about: "Fixture app", sign_in: { path: "/sign-in", email_label: "Email", password_label: "Password", submit: "Sign in", code_label: "Code", signed_in_path: "/app" },
      users: { owner: { email: "owner@example.test", password: "fixture-password", totp_secret: "fixture-totp" } },
      flows: [{ name: "Open app", user: "owner", start: "/app", steps: ["Check the app heading."] }],
    }));
    const runtime = { CODEHAWK_FLOWS_STAGE: "run", RUNNER_TEMP: dir, GITHUB_REPOSITORY: "owner/repo", PR_NUMBER: "42", GITHUB_TOKEN: "fixture-read-token", CODEHAWK_OPENAI_API_KEY: "fixture-provider-key", CODEHAWK_APPLICATION_IMAGE: `example/app@sha256:${"a".repeat(64)}`, CODEHAWK_APPLICATION_COMMAND: '["node","server.js"]' };
    const code = await main(["--library", "--flows", "flows.json"], runtime, () => {}, {
      github,
      gateway: {} as never,
      store: { put: async () => "" },
      spawn: (() => { throw new Error("fixture application start failure"); }) as never,
      exec: async () => ({ stdout: "", stderr: "", code: 0, signal: null, timedOut: false }),
    });
    expect(code).toBe(1);
    expect(requests.some((path) => path.includes("contents/.github/codehawk.json"))).toBe(true);
    expect(comments).toEqual([]);
    const artifact = JSON.parse(await readFile(join(dir, "codehawk-flows/report.json"), "utf8"));
    expect(artifact.body).toContain("Environment blocker");
    requests.length = 0;
    await rm("flows.json");
    expect(await main([], { CODEHAWK_FLOWS_STAGE: "report", RUNNER_TEMP: dir, GITHUB_REPOSITORY: "owner/repo", PR_NUMBER: "42", CODEHAWK_BOT_LOGIN: "codehawk-app[bot]", GITHUB_TOKEN: "fixture-write-token" }, () => {}, { github })).toBe(0);
    expect(comments).toEqual([artifact.body]);
    expect(requests.every((path) => path.includes("/issues/42/comments"))).toBe(true);
  } finally { process.chdir(previous); await rm(dir, { recursive: true, force: true }); }
});
