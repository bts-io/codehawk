export interface PatchLine { op: string; text: string }
export interface PatchHunk { oldStart: number; oldCount: number; newStart: number; newCount: number; lines: PatchLine[] }
export interface FilePatch { path: string; kind: string; hunks: PatchHunk[] }

export class DiffError extends Error {
  constructor(message: string|undefined) {
    super(message);
    this.name = "DiffError";
  }
}

const REFUSED = /^(rename |copy |similarity |dissimilarity |old mode|new mode|deleted file|new file mode|GIT binary patch|Binary files )/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function headerPath(raw: string, prefix: string) {
  const path = raw.split("\t")[0]!.trim();
  if (path === "/dev/null") return null;
  if (!path.startsWith(prefix)) throw new DiffError(`"${path}" does not start with ${prefix}`);
  return path.slice(prefix.length);
}

/**
 * Parses a unified diff of text files. Deletes, renames, mode changes, binary patches and "no newline" markers are
 * refused, so every file is either changed in place or created.
 */
export function parseUnifiedDiff(text: string) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) throw new DiffError("the diff is empty");
  const files: FilePatch[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (REFUSED.test(line)) throw new DiffError(`"${line.slice(0, 40)}" is not supported, only text files changed in place or created`);
    if (line.startsWith("diff --git ") || /^index [0-9a-f]+\.\.[0-9a-f]+/.test(line) || line.trim() === "") {
      i++;
      continue;
    }
    if (!line.startsWith("--- ")) throw new DiffError(`unexpected line "${line.slice(0, 60)}"`);
    const next = lines[i + 1];
    if (!next?.startsWith("+++ ")) throw new DiffError(`"${line.slice(0, 60)}" is not followed by a +++ line`);
    const oldPath = headerPath(line.slice(4), "a/");
    const newPath = headerPath(next.slice(4), "b/");
    if (newPath === null) throw new DiffError("deleting a file is not supported");
    if (oldPath !== null && oldPath !== newPath) throw new DiffError(`renaming "${oldPath}" to "${newPath}" is not supported`);
    const file: FilePatch = { path: newPath, kind: oldPath === null ? "add" : "modify", hunks: [] };
    i += 2;
    while (i < lines.length && lines[i]!.startsWith("@@")) {
      const match = HUNK.exec(lines[i]!);
      if (!match) throw new DiffError(`"${lines[i]!.slice(0, 60)}" is not a hunk header`);
      const hunk: PatchHunk = {
        oldStart: Number(match[1]), oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]), newCount: match[4] === undefined ? 1 : Number(match[4]), lines: [],
      };
      i++;
      let oldLeft = hunk.oldCount;
      let newLeft = hunk.newCount;
      while (oldLeft > 0 || newLeft > 0) {
        if (i >= lines.length) throw new DiffError(`a hunk of "${file.path}" ends early`);
        const body = lines[i]!;
        if (body.startsWith("\\")) throw new DiffError("a no-newline marker is not supported");
        const op = body === "" ? " " : body[0]!;
        const content = body === "" ? "" : body.slice(1);
        if (op === " ") {
          if (!oldLeft || !newLeft) throw new DiffError(`a hunk of "${file.path}" has more lines than it declares`);
          oldLeft--;
          newLeft--;
        } else if (op === "-") {
          if (!oldLeft) throw new DiffError(`a hunk of "${file.path}" has more lines than it declares`);
          oldLeft--;
        } else if (op === "+") {
          if (!newLeft) throw new DiffError(`a hunk of "${file.path}" has more lines than it declares`);
          newLeft--;
        } else throw new DiffError(`unexpected line "${body.slice(0, 60)}" in a hunk of "${file.path}"`);
        hunk.lines.push({ op, text: content });
        i++;
      }
      if (lines[i]?.startsWith("\\")) throw new DiffError("a no-newline marker is not supported");
      file.hunks.push(hunk);
    }
    if (!file.hunks.length) throw new DiffError(`"${file.path}" has no hunks`);
    if (file.kind === "add" && file.hunks.some((h) => h.oldCount !== 0 || h.lines.some((l: { op: string; }) => l.op !== "+"))) {
      throw new DiffError(`"${file.path}" is created, so every line must be an added line`);
    }
    files.push(file);
  }
  if (!files.length) throw new DiffError("the diff changes no file");
  return files;
}

/**
 * The file's new text. The context and removed lines must match the file exactly, there is no fuzz. A hunk is taken at
 * its stated line, or else at the one place in the file where its whole block appears.
 */
export function applyFilePatch(text: string | null, file: FilePatch) {
  if (file.kind === "add") {
    if (text !== null) throw new DiffError(`"${file.path}" already exists`);
    return `${file.hunks.flatMap((h) => h.lines.map((l) => l.text)).join("\n")}\n`;
  }
  if (text === null) throw new DiffError(`"${file.path}" does not exist`);
  const endsWithNewline = text.endsWith("\n");
  const source = text === "" ? [] : text.split("\n");
  if (endsWithNewline) source.pop();
  const out = [];
  let at = 0;
  for (const hunk of file.hunks) {
    const before = hunk.lines.filter((l: { op: string; }) => l.op !== "+").map((l) => l.text);
    const after = hunk.lines.filter((l: { op: string; }) => l.op !== "-").map((l) => l.text);
    const matches = (start: number) => start >= at && start + before.length <= source.length && before.every((l, k) => source[start + k] === l);
    let start = Math.max(0, hunk.oldStart - (before.length ? 1 : 0));
    if (!matches(start)) {
      const found = [];
      for (let s = at; s + before.length <= source.length; s++) if (before.length && matches(s)) found.push(s);
      if (found.length !== 1) throw new DiffError(`a hunk of "${file.path}" does not match the file`);
      start = found[0]!;
    }
    out.push(...source.slice(at, start), ...after);
    at = start + before.length;
  }
  out.push(...source.slice(at));
  return out.length ? out.join("\n") + (endsWithNewline ? "\n" : "") : "";
}
