import { readFile } from "node:fs/promises";
import { installUrl as install, siteUrl } from "../site-config.mjs";
import { htmlTags } from "./html-tags.mjs";
const html = await readFile(new URL("../dist/setup/index.html", import.meta.url), "utf8");
for (const { name, attrs } of htmlTags(html)) {
  if (name === "script" && !attrs.src) throw new Error("Setup page contains an inline script");
  for (const key of Object.keys(attrs)) if (key.toLowerCase() === "style" || /^on[a-z]+$/i.test(key)) throw new Error(`Setup page contains an inline attribute: ${key}`);
  for (const key of ["src", "href"]) {
    const value = attrs[key];
    if (!value || !/^(?:https?:)?\/\//i.test(value)) continue;
    const url = new URL(value, siteUrl);
    if (value !== install && !(url.origin === siteUrl && url.pathname.startsWith("/docs/"))) throw new Error(`Setup page contains an external ${key}`);
  }
}
console.log("Verified setup page scripts, attributes and links.");
