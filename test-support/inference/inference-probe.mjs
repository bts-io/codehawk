import { probe } from "./inference-probe-module.mjs";

const [kind, pid, namespace] = process.argv.slice(2);
// The module import above is repository-controlled code too.
process.stdout.write(`${JSON.stringify(probe(kind, pid, namespace))}\n`);
if (kind === "application") {
  const timer = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
  setTimeout(() => { clearInterval(timer); process.exit(2); }, 15000).unref();
}
