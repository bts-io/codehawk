import { serveBrowserWorker } from "../flows-browser-worker.ts";

serveBrowserWorker().catch(() => { process.exitCode = 1; });
