import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    pool: "forks",
    restoreMocks: true,
    unstubGlobals: true,
    coverage: {
      provider: "v8",
      include: ["packages/action/src/**/*.ts", "packages/shared/src/**/*.ts"],
      exclude: ["**/*.test.ts"],
      reporter: ["text-summary"],
      reportsDirectory: ".tmp/coverage",
      thresholds: { statements: 82, branches: 78, functions: 82, lines: 86 },
    },
    projects: [
      "packages/worker/vitest.config.ts",
      { test: { name: "shared", include: ["packages/shared/src/**/*.test.ts"], environment: "node" } },
      { test: { name: "action", testTimeout: 20_000, include: ["packages/action/src/**/*.test.ts"], environment: "node" } },
      { test: { name: "repository", testTimeout: 30_000, include: ["test/**/*.test.ts"], environment: "node" } },
    ],
  },
});
