import { test, onTestFinished } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { markers } from '../packages/action/scripts/public-guard.ts'

const selector = resolve('packages/action/scripts/mirror-commits.ts')
const guard = resolve('packages/action/scripts/public-guard.ts')
const utcEnv = { ...process.env, TZ: 'UTC' }
const workflow = readFileSync(new URL('../.forgejo/workflows/mirror.yml', import.meta.url), 'utf8')
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'mirror-guard-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env: utcEnv, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q')
  const remote = join(cwd, 'remote.git')
  git('init', '--bare', '-q', remote)
  const commit = (text: string) => {
    writeFileSync(join(cwd, 'fixture.txt'), text)
    git('add', 'fixture.txt')
    git('commit', '-qm', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  const select = (after: string) => spawnSync(process.execPath, [selector, after, remote], { cwd, env: utcEnv, encoding: 'utf8' })
  const scan = (result: ReturnType<typeof select>) => {
    assert.equal(result.status, 0, result.stderr)
    writeFileSync(join(cwd, 'commits'), result.stdout)
    return spawnSync(process.execPath, [guard, '--commits-from', 'commits'], { cwd, env: utcEnv, encoding: 'utf8' })
  }
  return { cwd, git, remote, commit, select, scan }
}

test("an empty bare remote scans all ancestry including removed content", () => {
  const { commit, select, scan } = fixture()
  const root = commit(markers[0]!.sample!)
  const after = commit('clean')
  const result = select(after)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(new Set(result.stdout.trim().split('\n')), new Set([after, root]))
  assert.equal(scan(result).status, 1)
})

test("an empty bare remote accepts a single clean squashed root", () => {
  const { commit, select, scan } = fixture()
  const after = commit('clean squashed release')
  const result = select(after)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), after)
  assert.equal(scan(result).status, 0)
})

test("partial bare remote excludes all known refs and scans commits since its last mirror", () => {
  const { git, remote, commit, select, scan } = fixture()
  const root = commit('public root')
  git('push', remote, `${root}:refs/heads/main`)
  const published = commit('already published branch')
  git('tag', '-a', '-m', 'public tag', 'v0')
  git('push', remote, `${published}:refs/heads/other`, 'refs/tags/v0')
  const missed = commit(markers[0]!.sample!)
  const before = commit('Forgejo before')
  const after = commit('Forgejo after')
  const result = select(after)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(new Set(result.stdout.trim().split('\n')), new Set([after, before, missed]))
  assert.equal(scan(result).status, 1)
})

test("unknown remote ref objects fail closed even on another branch", () => {
  const { cwd, git, remote, commit, select } = fixture()
  const after = commit('local')
  const foreign = join(cwd, 'foreign')
  mkdirSync(foreign)
  const otherGit = (...args: string[]) => execFileSync('git', args, { cwd: foreign, env: utcEnv, stdio: 'pipe', encoding: 'utf8' })
  otherGit('init', '-q')
  writeFileSync(join(foreign, 'foreign.txt'), 'foreign')
  otherGit('add', 'foreign.txt')
  otherGit('commit', '-qm', 'unrelated remote root')
  otherGit('push', remote, 'HEAD:refs/heads/other')
  const result = select(after)
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  assert.ok(!result.stderr.includes(remote))
})

test("remote read failure and invalid after fail closed", () => {
  const { cwd, remote, commit, select } = fixture()
  const after = commit('local')
  assert.equal(select('--all').status, 2)
  rmSync(remote, { recursive: true })
  const result = select(after)
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  assert.ok(!result.stderr.includes(cwd))
})

function runMirror(f: ReturnType<typeof fixture>, after: string, ref = 'refs/heads/public', failRead = false) {
  const runBlocks = [...workflow.matchAll(/^        run: \|\n((?:          .*\n|\n)+)/gm)]
    .map(m => m[1]!.replace(/^          /gm, ''))
  assert.equal(runBlocks.length, 1, 'one shell session shares SSH configuration for discovery, guard and push')
  const bin = join(f.cwd, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'package.json'), JSON.stringify({ type: 'commonjs' }))
  mkdirSync(join(f.cwd, 'packages/action/scripts'), { recursive: true })
  for (const file of ['mirror-commits.ts', 'public-guard.ts']) {
    writeFileSync(join(f.cwd, 'packages/action/scripts', file), readFileSync(resolve('packages/action/scripts', file)))
  }
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  // The fake accepts only local reads and pushes. It never connects to a service.
  writeFileSync(join(bin, 'git'), `#!/usr/bin/env node
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const remoteIndex = args.findIndex(a => a.startsWith('ssh://'))
if (remoteIndex !== -1) {
  const action = args.includes('ls-remote') ? 'read' : args.includes('push') ? 'push' : 'unexpected'
  fs.appendFileSync(process.env.TRACE, JSON.stringify({ action, ssh: process.env.GIT_SSH_COMMAND }) + '\\n')
  if (action === 'unexpected' || !process.env.GIT_SSH_COMMAND) process.exit(99)
  if (process.env.FAIL_READ === '1' && action === 'read') process.exit(98)
  args[remoteIndex] = process.env.LOCAL_REMOTE
}
const result = spawnSync(process.env.REAL_GIT, args, { stdio: 'inherit' })
process.exit(result.status ?? 97)
`, { mode: 0o755 })
  const trace = join(f.cwd, 'trace')
  const result = spawnSync('bash', ['-c', runBlocks[0]!], {
    cwd: f.cwd, encoding: 'utf8', env: {
      ...utcEnv, PATH: bin + ':' + process.env.PATH,
      REAL_GIT: realGit, LOCAL_REMOTE: f.remote, TRACE: trace,
      FAIL_READ: failRead ? '1' : '0', CODEHAWK_MIRROR_DEPLOY_KEY: 'fixture key',
      AFTER: after, BEFORE: after, PUSH_REF: ref,
    },
  })
  const actions = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(s => JSON.parse(s)) : []
  return { result, actions }
}

test("workflow reads remote and pushes under the same deploy key only after a clean guard", () => {
  const f = fixture()
  const after = f.commit('clean root')
  const { result, actions } = runMirror(f, after)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(actions.map((a: { action: string }) => a.action), ['read', 'push'])
  assert.equal(actions[0].ssh, actions[1].ssh)
  for (const option of ['IdentitiesOnly=yes', 'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UserKnownHostsFile=']) {
    assert.ok(actions[0].ssh.includes(option))
  }
  assert.equal(f.git('--git-dir', f.remote, 'rev-parse', 'refs/heads/main'), after)
})

for (const failure of ['history hit', 'remote read', 'tag metadata']) {
  test(`workflow prevents a push after ${failure}`, () => {
    const f = fixture()
    f.commit(failure === 'history hit' ? markers[0]!.sample! : 'clean')
    let after = f.commit('clean final tree')
    let ref = 'refs/heads/public'
    if (failure === 'tag metadata') {
      f.git('push', f.remote, `${after}:refs/heads/main`)
      f.git('tag', '-a', '-m', markers[0]!.sample!, 'v1')
      after = f.git('rev-parse', 'v1')
      ref = 'refs/tags/v1'
    }
    const { result, actions } = runMirror(f, after, ref, failure === 'remote read')
    assert.notEqual(result.status, 0)
    assert.deepEqual(actions.map((a: { action: string }) => a.action), ['read'])
    assert.ok(!result.stderr.includes(markers[0]!.sample!))
  })
}

test("the public branch publishes as GitHub main and the private main branch is never mirrored", () => {
  const f = fixture()
  const after = f.commit('clean root')
  const blocked = runMirror(f, after, 'refs/heads/main')
  assert.notEqual(blocked.result.status, 0)
  assert.deepEqual(blocked.actions, [])
  assert.match(workflow, /^    branches: \[public\]$/m)
})
