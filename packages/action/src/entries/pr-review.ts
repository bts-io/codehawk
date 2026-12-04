import { main } from "../pr-review.ts";

main().then((result) => { if (result && "setupProblem" in result) process.exitCode = 1; }).catch((error) => { console.error(`pr-review failed: ${(error as Error).message}`); process.exitCode = 1; });
