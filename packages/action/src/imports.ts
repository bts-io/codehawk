export type Alias = [string, string];
export interface ImportReader { show(sha: string, path: string): string | null; sha: string }
export interface ImportOptions extends ImportReader { configured?: Record<string, string>; cache?: Map<string, Alias[] | null> }
import { posix } from "node:path";

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const SPECIFIERS = [
  /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?["']([^"'\n]+)["']/g,
  /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["']([^"'\n]+)["']/g,
  /\bimport\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\brequire\(\s*["']([^"'\n]+)["']\s*\)/g,
];

/** Every module specifier a JS or TS file names in its imports, exports, dynamic imports and requires. */
export function importSpecifiers(text: string) {
  const found = new Set<string>();
  for (const pattern of SPECIFIERS) for (const match of String(text).matchAll(pattern)) found.add(match[1]!);
  return [...found];
}

/** JSON with comments and trailing commas, as tsconfig files are written. */
export function parseJsonc(text: string) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/**
 * The alias prefixes in force for `file`: the config's `import_aliases` (prefix to repo path) first, then the `paths`
 * of the nearest tsconfig.json above the file. Only exact entries and entries ending in `/*` are read.
 */
export function aliasesFor(file: string, { show, sha, configured = {}, cache = new Map() }: ImportOptions) {
  const aliases: Alias[] = Object.entries(configured).map(([prefix, target]) =>
    [prefix, prefix.endsWith("/") ? target.replace(/\/?$/, "/") : target]);
  let dir = posix.dirname(file);
  for (;;) {
    const path = dir === "." ? "tsconfig.json" : `${dir}/tsconfig.json`;
    if (!cache.has(path)) {
      const text = show(sha, path);
      let paths: Alias[] | null = null;
      if (text !== null) {
        try {
          const options = parseJsonc(text).compilerOptions ?? {};
          const base = posix.normalize(posix.join(dir, options.baseUrl ?? "."));
          paths = Object.entries(options.paths ?? {}).flatMap(([key, targets]) => {
            const target = Array.isArray(targets) ? targets[0] : null;
            if (typeof target !== "string") return [];
            if (key.endsWith("/*") && target.endsWith("/*")) {
              return [[key.slice(0, -1), `${posix.normalize(posix.join(base, target.slice(0, -1))).replace(/\/$/, "")}/`]];
            }
            return key.includes("*") ? [] : [[key, posix.normalize(posix.join(base, target))]];
          });
        } catch {
          paths = [];
        }
      }
      cache.set(path, paths);
    }
    const found = cache.get(path);
    if (found) return [...aliases, ...found];
    if (dir === ".") return aliases;
    dir = posix.dirname(dir);
  }
}

/** The repo file a specifier points at, trying the extensions and index files TypeScript would, or null. */
function resolveFile(base: string | null, { show, sha }: ImportReader) {
  if (!base || base.startsWith("..") || base.startsWith("/")) return null;
  const candidates = [base, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => `${base}/index${e}`)];
  if (/\.[cm]?js$/.test(base)) candidates.splice(1, 0, base.replace(/\.([cm]?)js$/, ".$1ts"), base.replace(/\.js$/, ".tsx"));
  return candidates.find((c) => SOURCE.test(c) && show(sha, c) !== null) ?? null;
}

/**
 * The local files `file` imports directly: relative specifiers and aliases, resolved to files that exist at `sha`.
 * Packages are left out.
 */
export function localImports(file: string, text: string, { show, sha, configured = {}, cache = new Map() }: ImportOptions) {
  if (!SOURCE.test(file)) return [];
  const aliases = aliasesFor(file, { show, sha, configured, cache });
  const out: string[] = [];
  for (const spec of importSpecifiers(text)) {
    let base = null;
    if (spec.startsWith("./") || spec.startsWith("../")) base = posix.normalize(posix.join(posix.dirname(file), spec));
    else {
      const alias = aliases.find(([prefix]) => (prefix.endsWith("/") ? spec.startsWith(prefix) : spec === prefix));
      if (alias) base = alias[0].endsWith("/") ? alias[1] + spec.slice(alias[0].length) : alias[1];
    }
    const resolved = resolveFile(base, { show, sha });
    if (resolved && resolved !== file && !out.includes(resolved)) out.push(resolved);
  }
  return out;
}
