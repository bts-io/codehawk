import { main } from "../weekly.ts";

main().then((result) => { if (result && "setupProblem" in result) process.exitCode = 1; }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
