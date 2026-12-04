import { test, expect } from "vitest";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const providerSecrets = ["CODEHAWK_OPENAI_API_KEY", "CODEHAWK_ANTHROPIC_API_KEY", "CODEHAWK_GOOGLE_API_KEY", "CODEHAWK_GATEWAY_TOKEN"];

test("moved fix and browser workflows accept settings without inference and forward every named provider secret", () => {
  for (const name of ["fix-issues", "browser-flows"]) {
    const yaml = read(`.github/workflows/${name}.yml`);
    const docs = read(`docs/${name}.md`);
    expect(yaml).not.toMatch(/^ {6}inference:/m);
    expect(yaml).toContain('default: ".github/codehawk.json"');
    expect(yaml).toContain("config-path: ${{ inputs.config_path }}");
    for (const key of providerSecrets) {
      expect(yaml).toContain(`      ${key}:\n        required: false`);
      expect(yaml).toContain(`secrets.${key} }}`);
      expect(docs).toContain(`\`${key}\``);
    }
    expect(docs).toContain("CODEHAWK_OPENAI_API_KEY: ${{ secrets.CODEHAWK_OPENAI_API_KEY }}");
    const posting = yaml.slice(yaml.indexOf(name === "fix-issues" ? "\n  publish:" : "\n  report:"));
    expect(posting).not.toMatch(/actions\/checkout|credential-[1-8]:|openai-api-key:|anthropic-api-key:|google-api-key:|gateway-token:/);
  }
});

test("weekly settings access and preview preparation stay within their workflow event slices", async () => {
  const { workflowSlice, WORKFLOW_JOBS } = await import("../packages/worker/src/workflows.ts");
  expect(workflowSlice("weekly-review.yml", "schedule")).toEqual({ contents: "read", issues: "write" });
  expect(workflowSlice("weekly-review.yml", "workflow_dispatch")).toEqual({ contents: "read", issues: "write" });
  expect(WORKFLOW_JOBS.filter((row) => "deployments" in row.permissions)).toEqual([
    { workflow: "preview-flows.yml", job: "report", events: ["pull_request"], permissions: { contents: "read", pull_requests: "write", deployments: "read" } },
  ]);
  const preview = read(".github/workflows/preview-flows.yml");
  expect(preview.slice(preview.indexOf("\n  report:"))).toContain("stage: report\n          target: preview");
  const browser = preview.slice(preview.indexOf("\n  flows:"), preview.indexOf("\n  report:"));
  expect(browser).not.toMatch(/id-token: write|actions\/token@|github-token:/);
});
