import { execFileSync } from 'node:child_process'

const git = (...args: string[]) => execFileSync('git', args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024 * 1024,
})

try {
  const [after, remote, ...extra] = process.argv.slice(2)
  if (extra.length || !/^[a-f0-9]{40}$/i.test(after ?? '') || !remote || remote.startsWith('-')) throw Error()
  git('rev-parse', '--verify', `${after}^{commit}`)
  // Inherit the deploy-key SSH configuration used by the subsequent push.
  const refs = git('ls-remote', remote)
  const excluded = new Set<string>()
  for (const line of refs.split('\n').filter(Boolean)) {
    const match = /^([a-f0-9]{40})\t\S+$/i.exec(line)
    if (!match) throw Error()
    // Never fetch or silently ignore an unknown public ref.
    git('cat-file', '-e', `${match[1]}^{object}`)
    excluded.add(match[1]!)
  }
  process.stdout.write(git('rev-list', after!, '--not', ...excluded))
} catch {
  console.error('Mirror commit discovery could not complete. Check remote access and local ref objects.')
  process.exitCode = 2
}
