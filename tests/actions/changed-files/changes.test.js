'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')

const { decide, parseGroups, run } = require('../../../.github/actions/changed-files/changes.js')
const { actionsFor } = require('../../support/actions.js')

const DEFAULT_GLOBS = ['*.php', '*phpstan*.neon*', '*composer.json', '*composer.lock']
const CALLER = '.github/workflows/phpstan.yml'

/** A pull request event, with the given overrides. */
function pullRequest(overrides = {}) {
  return {
    eventName: 'pull_request',
    globs: DEFAULT_GLOBS,
    changedCount: 1,
    caller: CALLER,
    listFiles: async () => ['README.md'],
    ...overrides,
  }
}

/** A file lister that fails the test when it is called. */
async function neverListed() {
  throw new Error('The files were listed.')
}

describe('changed-files', () => {
  describe('parseGroups', () => {
    it('parses JSON objects with array or string values', () => {
      assert.deepEqual(
        { ...parseGroups('{"php":["*.php"],"docs":"*.md\\nREADME.md"}') },
        {
          php: ['*.php'],
          docs: ['*.md', 'README.md'],
        },
      )
    })

    it('parses YAML mappings with indented or flush-left list items, inline values, and comments', () => {
      const yaml = `
# comment
views:
  - src/views/* # unquoted comment
  - 'src/admin_views/*' # single-quoted comment
  - "*.php" # double-quoted comment
  - "literal#hash.txt"
flush:
- *.txt
scripts: "*.sh" # inline value comment
inlineList: ["*.css"] # inline array comment
empty: []
`
      assert.deepEqual(
        { ...parseGroups(yaml) },
        {
          views: ['src/views/*', 'src/admin_views/*', '*.php', 'literal#hash.txt'],
          flush: ['*.txt'],
          scripts: ['*.sh'],
          inlineList: ['*.css'],
          empty: [],
        },
      )
    })

    it('treats __proto__ as a plain own group key without mutating Object.prototype', () => {
      const fromJson = parseGroups('{"__proto__":["*.php"]}')
      assert.equal(Object.getPrototypeOf(fromJson), null)
      assert.deepEqual(fromJson['__proto__'], ['*.php'])

      const fromYaml = parseGroups('__proto__:\n  - "*.php"\n')
      assert.equal(Object.getPrototypeOf(fromYaml), null)
      assert.deepEqual(fromYaml['__proto__'], ['*.php'])
    })

    it('returns an empty object when empty', () => {
      assert.deepEqual({ ...parseGroups('') }, {})
      assert.deepEqual({ ...parseGroups(undefined) }, {})
    })
  })

  describe('decide', () => {
    it('always runs for anything but a pull request', async () => {
      for (const eventName of ['push', 'workflow_dispatch', 'schedule']) {
        const res = await decide(
          pullRequest({ eventName, groups: { php: ['*.php'], md: ['*.md'] }, listFiles: neverListed }),
        )
        assert.equal(res.changed, true)
        assert.deepEqual(res.groups, { php: true, md: true })
      }
    })

    it('runs when no glob is given, without listing files', async () => {
      assert.equal((await decide(pullRequest({ globs: [], listFiles: neverListed }))).changed, true)
    })

    it('runs when the pull request changes 3000 files or more, without listing them', async () => {
      const big = await decide(
        pullRequest({ changedCount: 3000, groups: { php: ['*.php'] }, listFiles: neverListed }),
      )
      assert.equal(big.changed, true)
      assert.deepEqual(big.groups, { php: true })

      assert.equal(
        (
          await decide(
            pullRequest({
              changedCount: 2999,
              listFiles: async () => ({ paths: ['README.md'], entryCount: 2999 }),
            }),
          )
        ).changed,
        false,
      )
    })

    it('fails open when the API returns fewer files than changedCount or hits 3000 entries', async () => {
      const truncated = await decide(
        pullRequest({
          changedCount: 5,
          groups: { php: ['*.php'] },
          listFiles: async () => ({ paths: ['README.md'], entryCount: 1 }),
        }),
      )
      assert.equal(truncated.changed, true)
      assert.equal(truncated.warn, true)
      assert.deepEqual(truncated.groups, { php: true })

      const hitLimit = await decide(
        pullRequest({
          changedCount: 0,
          groups: { php: ['*.php'] },
          listFiles: async () => ({ paths: ['README.md'], entryCount: 3000 }),
        }),
      )
      assert.equal(hitLimit.changed, true)
      assert.equal(hitLimit.warn, true)
      assert.deepEqual(hitLimit.groups, { php: true })
    })

    it('fails open when listFiles throws an API error or rate limit', async () => {
      const result = await decide(
        pullRequest({
          groups: { php: ['*.php'], md: ['*.md'] },
          listFiles: async () => {
            throw new Error('API rate limit exceeded')
          },
        }),
      )
      assert.equal(result.changed, true)
      assert.equal(result.warn, true)
      assert.deepEqual(result.groups, { php: true, md: true })
      assert.match(result.reason, /API rate limit exceeded/)
    })

    it('runs when one file matches a glob', async () => {
      const result = await decide(
        pullRequest({
          changedCount: 2,
          listFiles: async () => ['README.md', 'src/A.php'],
        }),
      )

      assert.equal(result.changed, true)
      assert.equal(result.reason, 'Matched: src/A.php')
    })

    it('runs when the caller workflow changes and enables all groups', async () => {
      const result = await decide(
        pullRequest({
          groups: { php: ['*.php'], sh: ['*.sh'] },
          listFiles: async () => [CALLER],
        }),
      )

      assert.equal(result.changed, true)
      assert.deepEqual(result.groups, { php: true, sh: true })
      assert.match(result.reason, /the workflow itself/)
    })

    it('evaluates multiple named groups independently', async () => {
      const result = await decide(
        pullRequest({
          globs: [],
          changedCount: 2,
          groups: {
            views: ['src/views/*', 'src/admin_views/*'],
            scripts: ['*.sh'],
            changelog: ['*.php', '*.js', '!tests/*'],
          },
          listFiles: async () => ['dev_scripts/check.sh', 'tests/unit/FooTest.php'],
        }),
      )

      assert.equal(result.changed, true)
      assert.deepEqual(result.groups, {
        views: false,
        scripts: true,
        changelog: false,
      })
    })

    it('never exempts .php files under .github/ or nested src/.github/ paths including newlines', async () => {
      for (const file of [
        '.github/scripts/helper.php',
        'src/.github/plugin.php',
        'tests/.github/acceptance\nX.php',
      ]) {
        const result = await decide(
          pullRequest({
            globs: ['*.php', '!.github/*', '!*/.github/*', '!tests/*acceptance*'],
            listFiles: async () => [file],
          }),
        )
        assert.equal(result.changed, true, `expected ${file} not to be exempted`)
      }

      const nonPhp = await decide(
        pullRequest({
          globs: ['*', '!.github/*'],
          listFiles: async () => ['.github/ISSUE_TEMPLATE.md'],
        }),
      )
      assert.equal(nonPhp.changed, false)
    })

    it('skips when nothing matches', async () => {
      const result = await decide(
        pullRequest({
          changedCount: 2,
          listFiles: async () => ['README.md', 'docs/a.txt'],
        }),
      )

      assert.equal(result.changed, false)
      assert.match(result.reason, /No matching files/)
    })
  })

  describe('run', () => {
    const env = {
      REPOSITORY: 'stellarwp/plugin-toolbox',
      WORKFLOW_REF: `stellarwp/plugin-toolbox/${CALLER}@refs/pull/1/merge`,
      EVENT_NAME: 'pull_request',
      PR_NUMBER: '7',
      PR_CHANGED_FILES: '2',
      INPUT_CHANGED_FILES: '*.php\n*composer.json',
      INPUT_GROUPS: '',
    }

    /** The files endpoint, answering with the given file objects. */
    const files = (entries) => ({
      method: 'GET',
      path: '/repos/stellarwp/plugin-toolbox/pulls/7/files?per_page=100',
      body: entries.map((entry) => (typeof entry === 'string' ? { filename: entry } : entry)),
    })

    it('lists the files through the API and sets changed=true on a match', async (t) => {
      const { github, core, outputs, requests } = await actionsFor(t, [files(['README.md', 'a.php'])])

      await run({ github, core, env })

      assert.equal(outputs().changed, 'true')
      assert.equal(outputs().groups, '{}')
      assert.equal(requests.length, 1)
    })

    it('evaluates named groups in a single API call', async (t) => {
      const { github, core, outputs, requests } = await actionsFor(t, [
        files(['README.md', 'src/views/item.php']),
      ])

      await run({
        github,
        core,
        env: {
          ...env,
          INPUT_CHANGED_FILES: '',
          INPUT_GROUPS: 'views:\n  - src/views/*\nscripts:\n  - "*.sh"\n',
        },
      })

      assert.equal(outputs().changed, 'true')
      assert.deepEqual(JSON.parse(outputs().groups), { views: true, scripts: false })
      assert.equal(requests.length, 1)
    })

    it('fails open with a warning when the GitHub API returns an error', async (t) => {
      const { github, core, outputs, logged } = await actionsFor(t, [
        {
          method: 'GET',
          path: '/repos/stellarwp/plugin-toolbox/pulls/7/files?per_page=100',
          status: 403,
          body: { message: 'API rate limit exceeded' },
        },
      ])

      await run({
        github,
        core,
        env: { ...env, INPUT_GROUPS: '{"php":["*.php"]}' },
      })

      assert.equal(outputs().changed, 'true')
      assert.deepEqual(JSON.parse(outputs().groups), { php: true })
      assert.match(logged(), /::warning/)
    })

    it('fails open when the API request times out', async (t) => {
      const { core, outputs, logged } = await actionsFor(t)
      const hangingGithub = {
        rest: { pulls: { listFiles: () => {} } },
        paginate: () => new Promise(() => {}),
      }

      await run({
        github: hangingGithub,
        core,
        env: { ...env, INPUT_GROUPS: '{"php":["*.php"]}' },
        opts: { apiTimeoutMs: 25 },
      })

      assert.equal(outputs().changed, 'true')
      assert.deepEqual(JSON.parse(outputs().groups), { php: true })
      assert.match(logged(), /timed out/)
    })

    it('includes the old name of a renamed file', async (t) => {
      const { github, core, outputs } = await actionsFor(t, [
        files([{ filename: 'a.txt', previous_filename: 'a.php' }]),
      ])

      await run({ github, core, env: { ...env, PR_CHANGED_FILES: '1' } })

      assert.equal(outputs().changed, 'true')
    })

    it('finds the caller file from workflow_ref', async (t) => {
      const { github, core, outputs } = await actionsFor(t, [files([CALLER])])

      await run({ github, core, env: { ...env, PR_CHANGED_FILES: '1' } })

      assert.equal(outputs().changed, 'true')
    })

    it('keeps a space inside a glob', async (t) => {
      const { github, core, outputs } = await actionsFor(t, [files(['src/my plugin/A.php'])])

      await run({
        github,
        core,
        env: { ...env, PR_CHANGED_FILES: '1', INPUT_CHANGED_FILES: 'src/my plugin/*.php' },
      })

      assert.equal(outputs().changed, 'true')
    })

    it('sets changed=false when nothing matches', async (t) => {
      const { github, core, outputs } = await actionsFor(t, [files(['README.md'])])

      await run({ github, core, env: { ...env, PR_CHANGED_FILES: '1' } })

      assert.equal(outputs().changed, 'false')
    })

    it('does not call the API for a push', async (t) => {
      const { github, core, outputs, requests } = await actionsFor(t)

      await run({ github, core, env: { ...env, EVENT_NAME: 'push' } })

      assert.equal(outputs().changed, 'true')
      assert.equal(requests.length, 0)
    })
  })
})
