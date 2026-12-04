import { main } from "../settings-command.ts";

main().catch(() => {
  console.error("settings-command failed: could not process the command");
  process.exitCode = 1;
});
