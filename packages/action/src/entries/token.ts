import { appendFileSync } from "node:fs";
import { runRelatedToken, runToken } from "../token.ts";

process.exitCode = await (process.env.CODEHAWK_TOKEN_MODE === "related" ? runRelatedToken : runToken)(process.env, {
  fetch,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line) => { process.stdout.write(line + "\n"); },
  setOutput: (name, value) => {
    if (/[\r\n]/.test(value)) throw new Error("Token output must be a single line");
    appendFileSync(process.env.GITHUB_OUTPUT!, `${name}=${value}\n`);
  },
});
