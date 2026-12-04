import { setTimeout as sleep } from "node:timers/promises";
import { siteUrl } from "../site-config.mjs";
import { htmlTags } from "./html-tags.mjs";

const origin = new URL(process.argv[2] ?? siteUrl);
const paths = ["/", "/docs/", "/docs/getting-started/"];

async function get(path, type) {
  const url = new URL(path, origin);
  if (url.origin !== origin.origin) throw new Error(`Expected an asset on ${origin.origin}: ${path}`);
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(12_000) });
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith(type)) {
    await response.body?.cancel();
    throw new Error(`${path}: HTTP ${response.status}, expected 200 with ${type}`);
  }
  console.log(`${url.pathname}: 200 (${type})`);
  return response;
}

async function smoke() {
  const [landing] = await Promise.all(paths.map(async (path) => (await get(path, "text/html")).text()));
  const tags = Array.from(htmlTags(landing));
  const css = tags.find(({ name, attrs }) => name === "link" && attrs.rel === "stylesheet" && attrs.href?.startsWith("/"));
  const art = tags.find(({ name, attrs }) => name === "img" && attrs.src === "/logo-mark.png");
  if (!css || !art) throw new Error("Landing page must reference a stylesheet and the approved brand mark");
  await Promise.all([get(css.attrs.href, "text/css"), get(art.attrs.src, "image/png")].map(async (request) => (await request).body?.cancel()));
}

for (let attempt = 1; ; attempt++) {
  try {
    await smoke();
    break;
  } catch (error) {
    if (attempt === 8) throw error;
    console.log(`Smoke check ${attempt}: ${error.message}; retrying in 10 seconds`);
    await sleep(10_000);
  }
}
