import { main } from "../flows.ts";

main().then((code) => { process.exitCode = typeof code === "number" ? code : "skipped" in code && code.skipped === "settings_pending" ? 0 : 1; }, (error) => {
    console.error(`flows: ${(error as Error).message}`);
    process.exitCode = 2;
  });
