/**
 * The git reader of weekly-context.ts over a map of paths to file text. Rule globs are read as directory prefixes.
 * `between` is what changedBetween answers: a list of changed paths, or null (the default) for a commit it does not know.
 */
export function fakeGit(files: Record<string, string>, { changed = [], between = null }: { changed?: string[]; between?: string[] | null } = {}) {
  return {
    show: (_sha: string, path: string) => (path in files ? files[path]! : null),
    listFiles: (_sha: string, paths: string[]) =>
      Object.keys(files).filter((f) => paths.some((p: string) => f.startsWith(p.replace(/\*\*$/, "")))),
    changedSince: () => changed,
    changedBetween: () => between,
    revParse: () => "a".repeat(40),
    areas: (_sha: string, dir = ".claude/rules") => Object.keys(files).filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1, -3)),
  };
}
