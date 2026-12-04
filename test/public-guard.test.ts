import { test, onTestFinished } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { markers } from '../packages/action/scripts/public-guard.ts'

const utcEnv = { ...process.env, TZ: 'UTC' }
const scratch = tmpdir()
const script = resolve('packages/action/scripts/public-guard.ts')
function repo() {
  mkdirSync(scratch, { recursive: true })
  const cwd = mkdtempSync(join(scratch, 'codehawk-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env: utcEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-q')
  const put = (path: string, text: string | Buffer) => { writeFileSync(join(cwd, path), text); git('add', '--', path) }
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
  return { cwd, git, put, run }
}

const timezone = () => markers.flatMap(m => m.samples ?? [m.sample]).find(value => value === 'P' + 'KT')!
const commit = (git: (...args: string[]) => string) => { git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD') }
const rangeFromRoot = (git: (...args: string[]) => string) => '0'.repeat(40) + '..' + git('rev-parse', 'HEAD')

test("timezone abbreviation is case sensitive in trees and history", () => {
  const { put, git, run } = repo()
  put('fixture.txt', timezone().toLowerCase())
  commit(git)
  assert.equal(run().status, 0)
  assert.equal(run(rangeFromRoot(git)).status, 0)
  put('fixture.txt', timezone())
  commit(git)
  assert.equal(run().status, 1)
  assert.equal(run(rangeFromRoot(git)).status, 1)
})

test("binary paths are noted in the tree and history without scanning their bytes", () => {
  const { put, git, run } = repo()
  put('image.png', Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]), Buffer.from(timezone())]))
  commit(git)
  const tree = run()
  assert.equal(tree.status, 0)
  assert.match(tree.stderr, /note: skipped binary file "image.png"/)
  // Remove it from the current tree so only history can supply the note.
  git('rm', 'image.png')
  commit(git)
  const history = run(rangeFromRoot(git))
  assert.equal(history.status, 0)
  assert.match(history.stderr, /note: skipped binary file "image.png"/)
  put('fixture.txt', timezone())
  assert.equal(run().status, 1)
})

test("range skips arbitrary binary bytes even when the current tree has no binary", () => {
  const { put, git, run } = repo()
  put('image.png', Buffer.concat([Buffer.from([137, 80, 78, 71, 0, 255]), Buffer.from(timezone())]))
  commit(git)
  git('rm', 'image.png')
  commit(git)
  const result = run(rangeFromRoot(git))
  assert.equal(result.status, 0)
  assert.match(result.stderr, /note: skipped binary file "image.png"/)
})

test("markers in clean and empty file paths are redacted hits in the tree and history", () => {
  const { put, git, run } = repo()
  const path = timezone() + '.txt'
  put(path, '')
  commit(git)
  const tree = run()
  assert.equal(tree.status, 1)
  assert.match(tree.stderr, /\[redacted path\]:0:/)
  assert.ok(!tree.stderr.includes(path))
  git('rm', path)
  commit(git)
  const history = run(rangeFromRoot(git))
  assert.equal(history.status, 1)
  assert.ok(!history.stderr.includes(path))
})

const privateAddresses = [
  [10, 0, 0, 0], [10, 255, 255, 255],
  [172, 16, 0, 0], [172, 31, 255, 255],
  [192, 168, 0, 0], [192, 168, 255, 255],
  [100, 64, 0, 0], [100, 127, 255, 255],
]
for (const octets of privateAddresses) {
  for (const suffix of ['', '/24']) {
    test(`rejects private address ${octets[0]} block with ${suffix ? 'CIDR' : 'no suffix'}`, () => {
      const { put, run } = repo()
      const value = octets.join('.') + suffix
      put('fixture.txt', `endpoint=(${value})`)
      const result = run()
      assert.equal(result.status, 1)
      assert.ok(!result.stderr.includes(value))
    })
  }
}
test("addresses in URLs remain blocked and address boundaries reject version substrings", () => {
  const { put, run } = repo()
  for (const octets of privateAddresses) {
    put('fixture.txt', 'https://' + octets.join('.') + ':443/path')
    assert.equal(run().status, 1)
  }
  put('fixture.txt', ['1.10.0.207', '110.0.0.207', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '192.169.0.1', '10.300.0.1', 'v10.1.2.3', '10.1.2.3.4'].join('\n'))
  assert.equal(run().status, 0)
})

for (const field of ['message', 'author name', 'author email', 'committer name', 'committer email']) {
  test(`scans full commit ${field}`, () => {
    const { cwd, put, git, run } = repo()
    put('fixture.txt', 'clean')
    const bad = timezone()
    const env = {
      ...utcEnv,
      GIT_AUTHOR_NAME: field === 'author name' ? bad : 'Fixture',
      GIT_AUTHOR_EMAIL: field === 'author email' ? `${bad}@example.test` : 'fixture@example.test',
      GIT_COMMITTER_NAME: field === 'committer name' ? bad : 'Fixture',
      GIT_COMMITTER_EMAIL: field === 'committer email' ? `${bad}@example.test` : 'fixture@example.test',
    }
    execFileSync('git', ['commit', '-qm', field === 'message' ? `clean subject\n\nbody\n${bad}` : 'fixture'], { cwd, env, stdio: 'pipe' })
    assert.equal(run().status, 0)
    const result = run(rangeFromRoot(git))
    assert.equal(result.status, 1)
    assert.match(result.stderr, new RegExp(`commit .* ${field}`))
    assert.ok(!result.stderr.includes(bad))
  })
}

for (const field of ['message', 'tagger name', 'tagger email']) {
  test(`scans annotated tag ${field} even with no new commits`, () => {
    const { cwd, put, git, run } = repo()
    put('fixture.txt', 'clean')
    commit(git)
    const bad = timezone()
    execFileSync('git', ['tag', '-a', '-m', field === 'message' ? `clean subject\n\n${bad}` : 'fixture', 'v1'], {
      cwd, stdio: 'pipe', env: {
        ...utcEnv,
        GIT_COMMITTER_NAME: field === 'tagger name' ? bad : 'Fixture',
        GIT_COMMITTER_EMAIL: field === 'tagger email' ? `${bad}@example.test` : 'fixture@example.test',
      },
    })
    writeFileSync(join(cwd, 'commits'), '')
    const result = run('--commits-from', 'commits', '--push-object', git('rev-parse', 'v1'))
    assert.equal(result.status, 1)
    assert.match(result.stderr, new RegExp(`tag .* ${field}`))
    assert.ok(!result.stderr.includes(bad))
  })
}

test("clean annotated tags and lightweight tags pass with an empty commit list", () => {
  const { cwd, put, git, run } = repo()
  put('fixture.txt', 'clean')
  const head = commit(git)
  git('tag', '-a', '-m', 'public release', 'v1')
  writeFileSync(join(cwd, 'commits'), '')
  for (const object of [head, git('rev-parse', 'v1')]) {
    const result = run('--commits-from', 'commits', '--push-object', object)
    assert.equal(result.status, 0, result.stderr)
  }
  assert.equal(run('--commits-from', 'commits', '--push-object', 'f'.repeat(40)).status, 2)
})

test("explicit commit lists scan only selected history and fail closed on invalid input", () => {
  const { cwd, put, git, run } = repo()
  put('fixture.txt', timezone())
  const bad = commit(git)
  put('fixture.txt', 'clean')
  const clean = commit(git)
  writeFileSync(join(cwd, 'commits'), clean + '\n')
  assert.equal(run('--commits-from', 'commits').status, 0)
  writeFileSync(join(cwd, 'commits'), bad + '\n' + clean + '\n')
  assert.equal(run('--commits-from', 'commits').status, 1)
  for (const invalid of ['HEAD', 'f'.repeat(40), '--all']) {
    writeFileSync(join(cwd, 'commits'), invalid + '\n')
    assert.equal(run('--commits-from', 'commits').status, 2)
  }
  assert.equal(run('--commits-from', 'missing').status, 2)
})
for (const marker of markers) {
  for (const sample of marker.samples ?? [marker.sample]) {
    test(`rejects and redacts ${marker.reason}`, () => {
      const { put, run } = repo()
      put('fixture.txt', sample!)
      const result = run()
      assert.equal(result.status, 1)
      assert.ok(result.stderr.includes(marker.reason))
      assert.ok(!`${result.stdout}${result.stderr}`.includes(sample))
    })
  }
}
test("clean tree and exact path plus line allowlist", () => {
  const { put, run } = repo()
  put('clean.txt', 'Code Hawk\n')
  assert.equal(run().status, 0)
  const sample = markers[0]!.sample!
  put('fixture.txt', sample!)
  put('.public-guard-allow', JSON.stringify(['fixture.txt', sample]))
  assert.equal(run().status, 0)
  put('other.txt', sample!)
  assert.equal(run().status, 1)
  put('other.txt', 'clean')
  put('fixture.txt', sample + '/changed')
  assert.equal(run().status, 1)
})
test("only exact definition lines in the guard are self-excluded", () => {
  const { cwd, git, put, run } = repo()
  mkdirSync(join(cwd, 'packages/action/scripts'), { recursive: true })
  put('packages/action/scripts/public-guard.ts', readFileSync(script, 'utf8'))
  put('fixtures.mjs', readFileSync(new URL('./public-guard.test.ts', import.meta.url), 'utf8'))
  assert.equal(run().status, 0)
  put('packages/action/scripts/public-guard.ts', readFileSync(script, 'utf8') + '\n// ' + markers[0]!.sample!)
  assert.equal(run().status, 1)
})
test("range catches an added then removed hit", () => {
  const { git, put, run } = repo()
  const commit = () => git('commit', '-qm', 'fixture')
  put('fixture.txt', 'clean')
  commit()
  const before = git('rev-parse', 'HEAD')
  put('fixture.txt', markers[0]!.sample!)
  commit()
  put('fixture.txt', 'clean again')
  commit()
  assert.equal(run().status, 0)
  const result = run(`${before}..${git('rev-parse', 'HEAD')}`)
  assert.equal(result.status, 1)
  assert.ok(!result.stderr.includes(markers[0]!.sample!))
  assert.equal(run('invalid').status, 2)
})

test("new ref scans full ancestry and binary files are ignored", () => {
  const { put, git, run } = repo()
  put('image.bin', Buffer.from([0, 1, 2]))
  assert.equal(run().status, 0)
  put('fixture.txt', markers[0]!.sample!)
  git('commit', '-qm', 'fixture')
  put('fixture.txt', 'clean')
  git('commit', '-qam', 'fixture')
  assert.equal(run('0'.repeat(40) + '..' + git('rev-parse', 'HEAD')).status, 1)
})

for (const field of ['author', 'committer']) {
  for (const offset of ['+0500', '-0400', '-0000', '+0000']) {
    test(`commit ${field} date offset ${offset} is checked without disclosure`, () => {
      const { cwd, put, git, run } = repo()
      put('fixture.txt', 'clean')
      const head = commit(git)
      const raw = git('cat-file', 'commit', head)
        .replace(new RegExp(`^${field} (.*) \\d+ [+-]\\d{4}$`, 'm'),
          `${field} $1 1700000000 ${offset}`)
      const object = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
        cwd, env: utcEnv, input: raw, encoding: 'utf8',
      }).trim()
      writeFileSync(join(cwd, 'commits'), object + '\n')
      const result = run('--commits-from', 'commits')
      assert.equal(result.status, offset === '+0000' ? 0 : 1, result.stderr)
      assert.equal(result.stdout, '')
      assert.equal(result.stderr, offset === '+0000' ? '' : `${object} ${field} date: non-UTC timezone offset\n`)
      assert.ok(!result.stderr.includes('+0500'))
      assert.ok(!result.stderr.includes('2023-11-14'))
      assert.ok(!result.stderr.includes('1700000000'))
    })
  }
}

for (const offset of ['+0500', '-0400', '-0000', '+0000']) {
  test(`annotated tagger date offset ${offset} is checked without disclosure`, () => {
    const { cwd, put, git, run } = repo()
    put('fixture.txt', 'clean')
    const head = commit(git)
    const raw = `object ${head}\ntype commit\ntag v1\ntagger Fixture <fixture@example.test> 1700000000 ${offset}\n\nrelease\n`
    const object = execFileSync('git', ['hash-object', '-t', 'tag', '-w', '--stdin'], {
      cwd, env: utcEnv, input: raw, encoding: 'utf8',
    }).trim()
    writeFileSync(join(cwd, 'commits'), '')
    const result = run('--commits-from', 'commits', '--push-object', object)
    assert.equal(result.status, offset === '+0000' ? 0 : 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, offset === '+0000' ? '' : `${object} tagger date: non-UTC timezone offset\n`)
    assert.ok(!result.stderr.includes('+0500'))
    assert.ok(!result.stderr.includes('2023-11-14'))
    assert.ok(!result.stderr.includes('1700000000'))
  })
}
