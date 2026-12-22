'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const report = require('../../../.github/actions/plugin-check-report/plugin-check-report.js')

const PARTS = {
  commit: 'abc123',
  versions: { pluginCheck: '2.2.0', wordpress: '7.2' },
  checks: 'late_escaping\ni18n_usage',
  build: '{"plugin-slug":"give"}',
  pup: '2.0.0',
  toolbox: 'f00',
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-check-cache-'))

const answers = (plugin, wordpress) => async (url) => ({
  ok: true,
  json: async () => (url.includes('plugin-check') ? plugin : wordpress),
})

const goodFetch = answers({ version: '2.2.0' }, { offers: [{ current: '7.2' }] })

function fakeCore() {
  const core = { outputs: {}, notices: [] }
  core.setOutput = (name, value) => (core.outputs[name] = value)
  core.info = () => {}
  core.notice = (text) => core.notices.push(text)

  return core
}

describe('cacheKey', () => {
  it('names the commit and is the same for the same parts', () => {
    assert.match(report.cacheKey(PARTS), /^plugin-check-results-abc123-[0-9a-f]{16}$/)
    assert.equal(report.cacheKey(PARTS), report.cacheKey({ ...PARTS }))
  })

  for (const [name, change] of Object.entries({
    commit: { commit: 'def456' },
    'Plugin Check version': { versions: { pluginCheck: '2.3.0', wordpress: '7.2' } },
    'WordPress version': { versions: { pluginCheck: '2.2.0', wordpress: '7.3' } },
    'excluded checks': { checks: 'late_escaping' },
    'build inputs': { build: '{"plugin-slug":"other"}' },
    'toolbox files': { toolbox: 'f01' },
    'pup release': { pup: '2.1.0' },
  })) {
    it(`changes with the ${name}`, () => {
      assert.notEqual(report.cacheKey({ ...PARTS, ...change }), report.cacheKey(PARTS))
    })
  }
})

describe('hashFolder', () => {
  it('changes when a nested file changes', () => {
    const folder = temp()
    fs.mkdirSync(path.join(folder, 'workflows'))
    fs.writeFileSync(path.join(folder, 'workflows', 'a.yml'), 'one')
    const before = report.hashFolder(folder)
    fs.writeFileSync(path.join(folder, 'workflows', 'a.yml'), 'two')

    assert.notEqual(report.hashFolder(folder), before)
  })
})

describe('runCacheKey', () => {
  const env = { CACHE_COMMIT: 'abc123', CACHE_CHECKS: '', CACHE_BUILD: '{}', TOOLBOX_DIR: __dirname }

  it('sets the key', async () => {
    const core = fakeCore()

    assert.equal(await report.runCacheKey({ core, env, fetch: goodFetch }), 0)
    assert.match(core.outputs.key, /^plugin-check-results-abc123-/)
  })

  for (const [name, fetch] of Object.entries({
    'the request fails': async () => {
      throw new Error('offline')
    },
    'the answer is an error': async () => ({ ok: false, status: 500 }),
    'the answer has no version': answers({}, { offers: [] }),
  })) {
    it(`sets an empty key, and passes, when ${name}`, async () => {
      const core = fakeCore()

      assert.equal(await report.runCacheKey({ core, env, fetch }), 0)
      assert.equal(core.outputs.key, '')
      assert.equal(core.notices.length, 1)
    })
  }

  it('sets an empty key when there is no commit', async () => {
    const core = fakeCore()

    await report.runCacheKey({ core, env: { ...env, CACHE_COMMIT: '' }, fetch: goodFetch })
    assert.equal(core.outputs.key, '')
  })

  const latest = (tag) => async (url) =>
    url.includes('stellarwp/pup') ? { ok: true, json: async () => ({ tag_name: tag }) } : goodFetch(url)

  async function run(version, fetch) {
    const core = fakeCore()
    await report.runCacheKey({ core, env: { ...env, CACHE_PUP_VERSION: version }, fetch })

    return core.outputs
  }

  it('resolves latest to a pup release, puts it in the key and outputs it', async () => {
    const first = await run('latest', latest('2.0.0'))
    const second = await run('latest', latest('2.1.0'))

    assert.equal(first['pup-release'], '2.0.0')
    assert.equal(second['pup-release'], '2.1.0')
    assert.notEqual(first.key, second.key)
  })

  it('asks nothing about pup for a pinned release', async () => {
    const outputs = await run('2.0.0', goodFetch)

    assert.equal(outputs['pup-release'], '2.0.0')
    assert.match(outputs.key, /^plugin-check-results-abc123-/)
  })

  it('sets an empty key and release when latest cannot be read', async () => {
    const outputs = await run('latest', async (url) =>
      url.includes('stellarwp/pup') ? { ok: false, status: 403 } : goodFetch(url)
    )

    assert.deepEqual(outputs, { key: '', 'pup-release': '' })
  })

  it('bounds the pup lookup with a timeout', async () => {
    let signal
    await run('latest', async (url, options) => {
      if (url.includes('stellarwp/pup')) {
        signal = options.signal
      }

      return latest('2.0.0')(url)
    })

    assert.ok(signal instanceof AbortSignal)
  })
})
