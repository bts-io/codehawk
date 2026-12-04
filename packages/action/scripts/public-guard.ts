// Reviewed marker definitions are the only self-excluded source lines.
export const markers = [
  { reason: 'private forge domain', pattern: /(?:[a-z0-9-]+\.)*h1n054ur\.dev\b/i, sample: 'https://git.h1n054ur.dev' },
  { reason: 'private notes domain', pattern: /\bnb\.h1n054ur\.dev\b/i, sample: 'https://nb.h1n054ur.dev' },
  { reason: 'private network name', pattern: /tail88abdf/i, sample: 'tail88abdf' },
  { reason: 'private network domain', pattern: /\.ts\.net\b/i, sample: 'host.ts.net' },
  { reason: 'private network address', pattern: /(?<![\w.])(?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}(?![\w.])/, samples: ['https://10.2.3.4/a', 'http://172.16.0.1', 'ssh://192.168.1.2', '100.64.0.1/10'] },
  { reason: 'private location', pattern: /\b(?:Karachi|Pakistan)\b/i, samples: ['Karachi', 'Pakistan'] },
  { reason: 'private timezone', pattern: /\bPKT\b/, sample: 'PKT' },
  { reason: 'cloud account identifier', pattern: /\b(?:account_id|CLOUDFLARE_ACCOUNT_ID)\b["'\s:=]{1,20}[a-f0-9]{32}\b/i, samples: ['account_id = "0123456789abcdef0123456789abcdef"', 'CLOUDFLARE_ACCOUNT_ID: 0123456789abcdef0123456789abcdef'] },
  { reason: 'private client name', pattern: /\b(?:alder|aldernco|gingersport|questfa)\b/i, samples: ['alder', 'aldernco', 'gingersport', 'questfa'] },
  { reason: 'private repository name', pattern: /\bbts-infra\b/i, sample: 'bts-infra' },
]

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const self = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')
const definitionEnd = self.indexOf(']')
const definitions = new Set(self.slice(1, definitionEnd + 1))
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024 * 1024 })
const gitBytes = (...args: string[]) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024 * 1024 })
const shaPattern = /^[a-f0-9]{40}$/i

interface ScanOptions { commitsFrom?: string; pushObject?: string }

export function scan(range?: string, { commitsFrom, pushObject }: ScanOptions = {}) {
  const allowed = new Set()
  try {
    for (const line of readFileSync('.public-guard-allow', 'utf8').split('\n')) {
      if (!line.trim() || line.startsWith('#')) continue
      const entry = JSON.parse(line)
      if (!Array.isArray(entry) || entry.length !== 2 || !entry.every(v => typeof v === 'string')) throw Error()
      allowed.add(JSON.stringify(entry))
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('Invalid allowlist')
  }
  let hits = 0
  const pathLabel = (path: string) => markers.some(m => m.pattern.test(path)) ? '[redacted path]' : JSON.stringify(path)
  const inspectValue = (label: string, number: number, line: string) => {
    for (const marker of markers) {
      if (!marker.pattern.test(line)) continue
      console.error(`${label}:${number}: ${marker.reason}`)
      hits++
    }
  }
  const inspect = (path: string, number: number, line: string) => {
    if (path === '.public-guard-allow') return
    if (path === 'packages/action/scripts/public-guard.ts' && definitions.has(line)) return
    if (allowed.has(JSON.stringify([path, line]))) return
    inspectValue(pathLabel(path), number, line)
  }
  const inspectPath = (path: string) => inspectValue(pathLabel(path), 0, path)
  const skipBinary = (path: string, content: Buffer) => {
    if (!content.includes(0)) return false
    console.error(`note: skipped binary file ${pathLabel(path)}`)
    return true
  }
  const inspectMetadata = (label: string, value: string) => {
    value.split('\n').forEach((line, index) => inspectValue(label, index + 1, line))
  }
  const inspectOffset = (object: string, field: string, date: string) => {
    if (date === '+0000') return
    console.error(`${object} ${field}: non-UTC timezone offset`)
    hits++
  }
  for (const path of git('ls-files', '-z').split('\0').filter(Boolean)) {
    inspectPath(path)
    const content = readFileSync(path)
    if (skipBinary(path, content)) continue
    const lines = content.toString('utf8').split('\n')
    lines.forEach((line, index) => inspect(path, index + 1, line))
  }
  let commits: string[] = []
  if (commitsFrom !== undefined) {
    if (range !== undefined) throw Error('Choose a range or commit list')
    commits = readFileSync(commitsFrom, 'utf8').split('\n').filter(Boolean)
    if (commits.some(commit => !shaPattern.test(commit))) throw Error('Expected full commit SHAs')
  } else if (range !== undefined) {
    if (!/^[a-f0-9]{40}\.\.[a-f0-9]{40}$/i.test(range)) throw Error('Expected a full SHA range')
    const revisions = range.startsWith('0'.repeat(40) + '..') ? range.slice(42) : range
    commits = git('rev-list', revisions).trim().split('\n').filter(Boolean)
  }
  for (const commit of new Set(commits)) {
    if (git('cat-file', '-t', commit).trim() !== 'commit') throw Error('Expected a commit object')
    const fields = ['message', 'author name', 'author email', 'committer name', 'committer email']
    const values = git('show', '-s', '--format=%B%x00%an%x00%ae%x00%cn%x00%ce', commit).split('\0')
    fields.forEach((field, index) => inspectMetadata(`commit ${commit} ${field}`, values[index]!))
    const header = git('cat-file', 'commit', commit).split('\n\n', 1)[0]!
    for (const field of ['author', 'committer']) {
      const date = new RegExp(`^${field} .* <[^<>]*> \\d+ ([+-]\\d{4})$`, 'm').exec(header)
      if (!date) throw Error('Invalid commit date')
      inspectOffset(commit, `${field} date`, date[1]!)
    }
    const parents = git('rev-list', '--parents', '-n', '1', commit).trim().split(' ').slice(1)
    // Compare every merge parent so merged additions are covered too.
    for (const parent of parents.length ? parents : [null]) {
      const base = parent ? ['diff', parent, commit] : ['diff-tree', '--root', '--no-commit-id', '-r', commit]
      const paths = git(...base, '--name-only', '-z', '--no-renames').split('\0').filter(Boolean)
      for (const path of paths) {
        inspectPath(path)
        const entry = git('ls-tree', '-z', commit, '--', path)
        const blob = /^\d+ blob ([a-f0-9]{40})\t/.exec(entry)
        if (blob && skipBinary(path, gitBytes('cat-file', 'blob', blob[1]!))) continue
        const patch = git(...base, '--no-ext-diff', '--no-textconv', '--text', '--no-renames', '--unified=0', '--', path)
        let number = 0
        let inHunk = false
        for (const line of patch.split('\n')) {
          const hunk = /^@@ .* \+(\d+)(?:,\d+)? @@/.exec(line)
          if (hunk) { number = Number(hunk[1]); inHunk = true; continue }
          if (!inHunk) continue
          if (line.startsWith('+')) inspect(path, number++, line.slice(1))
          else if (line.startsWith(' ')) number++
        }
      }
    }
  }

  if (pushObject !== undefined) {
    if (!shaPattern.test(pushObject)) throw Error('Expected a full pushed object SHA')
    let object = pushObject
    while (git('cat-file', '-t', object).trim() === 'tag') {
      const raw = git('cat-file', 'tag', object)
      const separator = raw.indexOf('\n\n')
      if (separator === -1) throw Error('Invalid tag object')
      const header = raw.slice(0, separator)
      const tagger = /^tagger (.*) <([^<>]*)> \d+ ([+-]\d{4})$/m.exec(header)
      if (!tagger) throw Error('Invalid tagger')
      inspectOffset(object, 'tagger date', tagger[3]!)
      inspectMetadata(`tag ${object} message`, raw.slice(separator + 2))
      inspectMetadata(`tag ${object} tagger name`, tagger[1]!)
      inspectMetadata(`tag ${object} tagger email`, tagger[2]!)
      const target = /^object ([a-f0-9]{40})$/m.exec(header)
      if (!target) throw Error('Invalid tag target')
      object = target[1]!
    }
    if (git('cat-file', '-t', object).trim() !== 'commit') throw Error('Expected a commit target')
  }
  return hits ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    let range: string | undefined
    const options: ScanOptions = {}
    while (args.length) {
      const arg = args.shift()!
      if (arg === '--commits-from' || arg === '--push-object') {
        const key = arg === '--commits-from' ? 'commitsFrom' : 'pushObject'
        if (options[key] !== undefined || !args.length) throw Error()
        options[key] = args.shift()!
      } else if (arg.startsWith('-') || range !== undefined) throw Error()
      else range = arg
    }
    process.exitCode = scan(range, options)
  } catch {
    console.error('Public guard could not complete. Check the tree, allowlist and revision inputs.')
    process.exitCode = 2
  }
}
