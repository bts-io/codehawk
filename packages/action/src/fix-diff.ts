export interface TestCommand { paths: string[]; run: string[] }
import { matchesGlob } from "node:path";

/** What a fix may never change: workflows, bot config, manifests, lockfiles, and the files that decide what a test run executes. */
export const DENY_PATHS = [
  ".github/**", "**/package.json", "package.json", "package-lock.json", "**/package-lock.json", "pnpm-lock.yaml", "yarn.lock",
  "bun.lock", "bun.lockb", ".npmrc", "**/.npmrc", ".gitattributes", ".gitmodules", ".husky/**",
  "conftest.py", "**/conftest.py", "pytest.ini", "**/pytest.ini", "pyproject.toml", "**/pyproject.toml", "setup.cfg", "**/setup.cfg",
  "tox.ini", "**/tox.ini", "tsconfig*.json", "**/tsconfig*.json", "vitest.config.*", "**/vitest.config.*", "vite.config.*",
  "**/vite.config.*", "jest.config.*", "**/jest.config.*", "playwright.config.*", "**/playwright.config.*", ".mocharc*",
  "**/.mocharc*", "babel.config.*", "**/babel.config.*", ".babelrc*", "**/.babelrc*",
];

const inGlobs = (path: string, globs: string[]) => globs.some((glob: string) => matchesGlob(path, glob));

/** The argv of the first test command whose globs match `path`, or null when none does. */
export function testCommandFor(path: string, testCommands: TestCommand[]) {
  return testCommands.find((command) => inGlobs(path, command.paths))?.run ?? null;
}

/** What is wrong with the files a fix wants to change, one sentence each. An empty list means the shape is fine. */
export function diffProblems(files: { path: string }[], { testCommands, denyPaths = [], maxFiles = 10 }: { testCommands: TestCommand[]; denyPaths?: string[]; maxFiles?: number }) {
  const problems = [];
  const seen = new Set();
  for (const { path } of files) {
    const parts = String(path).split("/");
    if (!path || path.startsWith("/") || parts.includes("..") || parts.includes(".") || parts.includes("") ) {
      problems.push(`"${path}" is not a path inside the repository`);
    } else if (parts[0] === ".git" || parts.includes(".git")) {
      problems.push(`"${path}" is not a file a fix may change`);
    } else if (inGlobs(path, [...DENY_PATHS, ...denyPaths])) {
      problems.push(`"${path}" is not a file a fix may change`);
    }
    if (seen.has(path)) problems.push(`"${path}" appears twice`);
    seen.add(path);
  }
  if (files.length > maxFiles) problems.push(`a fix may change at most ${maxFiles} files, this one changes ${files.length}`);
  const tests = files.filter((f) => testCommandFor(f.path, testCommands));
  if (!tests.length) problems.push("the fix has no test file that the test commands run");
  else if (tests.length === files.length) problems.push("the fix changes nothing outside the tests");
  return problems;
}
