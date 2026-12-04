import type { ReviewedFile } from "./pr-diff.ts";

export const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|cs|rb|php|sh|bash|zsh|sql|graphql|gql|proto|vue|svelte)$/i;

const COMMON = new Set([
  "about", "abstract", "after", "alias", "all", "also", "and", "any", "args", "as", "async", "await", "base", "before", "begin",
  "bool", "boolean", "break", "byte",
  "case", "catch", "char", "class", "config", "const", "context", "continue", "data", "def", "default", "delete", "do", "double",
  "elif", "else", "end", "enum", "error", "event", "except", "export", "extends", "false", "file", "final", "finally", "float",
  "first", "for", "from", "func", "function", "get", "goto", "has", "have", "if", "implements", "import", "in", "index", "input", "int",
  "integer", "interface", "internal", "into", "is", "item", "lambda", "last", "let", "line", "list", "long", "main", "match", "mod", "module",
  "name", "namespace", "new", "next", "node", "none", "not", "null", "number", "object", "of", "only", "options", "or", "other", "out", "output",
  "override", "package", "pass", "path", "print", "private", "promises", "protected", "public", "raise", "readonly", "record",
  "ref", "repository", "request", "require", "response", "result", "return", "self", "set", "sha", "short", "snapshot", "source",
  "some", "src", "static", "string", "struct", "super", "switch", "test", "text", "than", "that", "the", "then", "there", "these", "this", "those",
  "throw", "trait", "true", "try", "type", "typeof", "undefined", "union", "unsafe", "use", "used", "user", "using", "value",
  "var", "void", "when", "where", "which", "while", "will", "with", "without", "yield",
]);

const IDENTIFIER = /(?<![$\p{ID_Continue}])(?<name>[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*)/u;
const C_COMMENTS = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/;
const TRIPLE_QUOTED = /"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)/;
const DOUBLE_QUOTED = /"(?:\\[\s\S]|[^"\\])*(?:"|$)/;
const SINGLE_QUOTED = /'(?:\\[\s\S]|[^'\\])*(?:'|$)/;
const BACKTICK_QUOTED = /\x60(?:\\[\s\S]|[^\x60\\])*(?:\x60|$)/;
const RUST_CHAR = /'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\r\n])'/u;
const RUST_RAW_STRING = /(?:br|cr|r)(?<hashes>#*)"[\s\S]*?(?:"\k<hashes>|$)/;

function tokensFor(path: string) {
  const patterns = [];
  if (/\.(?:py|rb|sh|bash|zsh|php|graphql|gql)$/i.test(path)) patterns.push(/#[^\r\n]*/);
  if (!/\.(?:py|rb|sh|bash|zsh|graphql|gql)$/i.test(path)) patterns.push(C_COMMENTS);
  if (/\.(?:vue|svelte)$/i.test(path)) patterns.push(/<!--[\s\S]*?(?:-->|$)/);
  if (/\.sql$/i.test(path)) patterns.push(/--[^\r\n]*/, /\$(?<tag>[A-Za-z_]\w*|)\$[\s\S]*?(?:\$\k<tag>\$|$)/);
  if (/\.(?:py|java|kts?|graphql|gql|cs)$/i.test(path)) patterns.push(TRIPLE_QUOTED);
  if (/\.rs$/i.test(path)) patterns.push(RUST_RAW_STRING, RUST_CHAR);
  else patterns.push(SINGLE_QUOTED);
  patterns.push(DOUBLE_QUOTED, BACKTICK_QUOTED, IDENTIFIER);
  return new RegExp(patterns.map((pattern) => pattern.source).join("|"), "gu");
}

function* codeIdentifiers(path: string, text: string, addedLines?: Set<number>, firstLine = 1) {
  if (!SOURCE_FILE.test(path)) return;
  let line = firstLine;
  let newline = addedLines ? text.indexOf("\n") : -1;
  for (const token of text.matchAll(tokensFor(path))) {
    const name = token.groups?.name;
    if (!name || name.length < 4 || COMMON.has(name.toLowerCase())) continue;
    while (newline !== -1 && newline < token.index) {
      line++;
      newline = text.indexOf("\n", newline + 1);
    }
    if (!addedLines || addedLines.has(line)) yield name;
  }
}

export function* changedIdentifiers(entry: ReviewedFile) {
  if (!SOURCE_FILE.test(entry.file)) return;
  const addedLines = new Set<number>();
  let source = entry.source;
  if (source === undefined) {
    const lines = [];
    for (const record of entry.records) {
      if (record.kind === "-") continue;
      lines.push(record.text);
      if (record.kind === "+") addedLines.add(lines.length);
    }
    source = lines.join("\n");
  } else {
    for (const record of entry.records) {
      if (record.kind === "+" && record.line !== null) addedLines.add(record.line);
    }
  }
  // Read surrounding lines so the tokenizer knows when an added line is inside a comment or string.
  if (!addedLines.size) return;
  yield* codeIdentifiers(entry.file, source, addedLines, entry.sourceStartLine);
  yield* enclosingDeclarations(entry.file, source, addedLines, entry.sourceStartLine ?? 1);
}

const ENCLOSING = /\b(?:function|class|def|func|fn|struct|trait|impl)\s+([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g;

// A change inside an existing function or class makes its callers relevant. The nearest unchanged function or class
// declaration above each added line counts, read with comments and strings removed.
function* enclosingDeclarations(path: string, source: string, addedLines: Set<number>, firstLine: number) {
  const code = source.replace(tokensFor(path), (token, ...rest) => {
    const groups = rest.at(-1) as Record<string, string | undefined> | undefined;
    return groups?.name ? token : token.replace(/[^\r\n]/g, " ");
  });
  const lines = code.split(/\r?\n/);
  for (const line of addedLines) {
    const index = line - firstLine;
    for (let above = index - 1; above >= Math.max(0, index - 20); above--) {
      if (addedLines.has(above + firstLine)) continue;
      const text = lines[above];
      if (text === undefined) continue;
      const found = [...text.matchAll(ENCLOSING)].at(-1);
      const name = found?.[1] ?? found?.[2];
      if (!name) continue;
      if (name.length >= 4 && !COMMON.has(name.toLowerCase())) yield name;
      break;
    }
  }
}

export function identifierReasons(path: string, text: string, terms: ReadonlySet<string>) {
  if (!terms.size) return [];
  const matches = new Set<string>();
  for (const name of codeIdentifiers(path, text)) {
    if (terms.has(name)) matches.add(name);
    if (matches.size === terms.size) break;
  }
  return [...terms].filter((name) => matches.has(name)).slice(0, 3).map((name) => "uses " + name);
}
