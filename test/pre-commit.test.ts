import { test } from 'vitest'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const hook = resolve('.githooks/pre-commit')
const message = 'Code Hawk commits use UTC. Run git with TZ=UTC.\n'
for (const zone of ['UTC', 'Etc/GMT-5']) {
  for (const field of ['GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE']) {
    for (const date of [undefined, '', '2023-11-14 22:13:20 +0000', '2023-11-14 22:13:20 +0500', '2023-11-14 22:13:20 +0000extra']) {
      test(`pre-commit checks ${zone} and ${field} with ${JSON.stringify(date)}`, () => {
        const env: NodeJS.ProcessEnv = { ...process.env, TZ: zone }
        delete env.GIT_AUTHOR_DATE
        delete env.GIT_COMMITTER_DATE
        if (date !== undefined) env[field] = date
        const result = spawnSync(hook, [], { env, encoding: 'utf8' })
        const passes = zone === 'UTC' && (date === undefined || date.endsWith(' +0000'))
        assert.equal(result.status, passes ? 0 : 1, result.stderr)
        assert.equal(result.stdout, '')
        assert.equal(result.stderr, passes ? '' : message)
      })
    }
  }
}
