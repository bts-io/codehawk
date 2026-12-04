import { main } from "../fix-request.ts";

main().then((result) => { if (result && "setupProblem" in result) process.exitCode = 1; }).catch((error) => {
    console.error(`fix-request failed: ${(error as Error).message}`);
    process.exitCode = 1;
  });
