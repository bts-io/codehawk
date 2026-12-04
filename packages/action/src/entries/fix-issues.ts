import { main } from "../fix-issues.ts";

main().then((result) => { if (result && "setupProblem" in result) process.exitCode = 1; }).catch((error) => {
    console.error(`fix-issues failed: ${(error as Error).message}`);
    process.exitCode = 1;
  });
