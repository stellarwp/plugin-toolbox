'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')

const {
  runWpTestMatrix,
  pickVersions,
  readCount,
  VERSION_CHECK_URL,
} = require('../../../.github/actions/wp-test-matrix/wp-test-matrix.js')
const { coreWithOutputs } = require('../../support/actions.js')

/** The offers as api.wordpress.org gave them, cut to the newest branches: the latest release twice. */
const OFFERS = [
  { response: 'upgrade', version: '7.1.5' },
  { response: 'autoupdate', version: '7.1.5' },
  { response: 'autoupdate', version: '7.0.9' },
  { response: 'autoupdate', version: '6.9.12' },
  { response: 'autoupdate', version: '6.8.13' },
]

/** A fetch answering each request with the next of the given responses, recording the URLs. */
function answers(...responses) {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    const next = responses[Math.min(calls.length, responses.length) - 1]
    if (next instanceof Error) {
      throw next
    }
    return new Response(typeof next === 'string' ? next : JSON.stringify(next), { status: next?.status ?? 200 })
  }
  return { fetchImpl, calls }
}

describe('wp-test-matrix', () => {
  describe('readCount', () => {
    it('reads a whole number', () => {
      assert.equal(readCount(' 3 '), 3)
      assert.equal(readCount('12'), 12)
    })

    it('refuses zero, a negative, a fraction, a word and empty', () => {
      for (const value of ['0', '-1', '2.5', 'three', '', '03']) {
        assert.throws(() => readCount(value), /count must be a whole number of at least 1/, value)
      }
    })
  })

  describe('pickVersions', () => {
    it('lists the newest X.Y releases at their latest patch, newest first', () => {
      assert.deepEqual(pickVersions(OFFERS, 3), ['7.1.5', '7.0.9', '6.9.12'])
    })

    it('counts the latest release once although it is offered twice', () => {
      assert.deepEqual(pickVersions(OFFERS, 2), ['7.1.5', '7.0.9'])
    })

    it('keeps the highest patch of a branch whatever the order', () => {
      const offers = [{ version: '7.1.2' }, { version: '6.9.10' }, { version: '7.1.10' }, { version: '7.0' }]

      assert.deepEqual(pickVersions(offers, 3), ['7.1.10', '7.0', '6.9.10'])
    })

    it('orders 7.10 above 7.9, which a string sort does not', () => {
      assert.deepEqual(pickVersions([{ version: '7.9.1' }, { version: '7.10' }], 2), ['7.10', '7.9.1'])
    })

    it('skips a beta, an RC and anything that is not a version', () => {
      const offers = [{ version: '7.2-RC1' }, { version: '7.2-beta3' }, { version: null }, {}, null, ...OFFERS]

      assert.deepEqual(pickVersions(offers, 1), ['7.1.5'])
    })

    it('lists fewer when fewer are offered', () => {
      assert.deepEqual(pickVersions(OFFERS.slice(0, 3), 3), ['7.1.5', '7.0.9'])
      assert.deepEqual(pickVersions(undefined, 3), [])
    })
  })

  describe('runWpTestMatrix', () => {
    /** The waits between attempts, recorded instead of slept, so the suite stays fast. */
    let waits

    async function run(t, env, fetchImpl) {
      const { core, outputs, summary } = await coreWithOutputs(t)
      waits = []
      const sleep = async (ms) => {
        waits.push(ms)
      }
      await runWpTestMatrix({ core, env, fetchImpl, sleep })
      return { outputs: outputs(), summary: summary() }
    }

    it('writes the versions as a JSON array for fromJSON, and the summary', async (t) => {
      const { fetchImpl, calls } = answers({ offers: OFFERS })

      const { outputs, summary } = await run(t, { INPUT_COUNT: '3' }, fetchImpl)

      assert.deepEqual(calls, [VERSION_CHECK_URL])
      assert.deepEqual(waits, [])
      assert.equal(outputs.versions, '["7.1.5","7.0.9","6.9.12"]')
      assert.match(summary, /WordPress test matrix: `\["7\.1\.5","7\.0\.9","6\.9\.12"\]`/)
    })

    it('refuses a bad count before any lookup', async (t) => {
      const { fetchImpl, calls } = answers({ offers: OFFERS })

      await assert.rejects(run(t, { INPUT_COUNT: '0' }, fetchImpl), /count must be/)
      assert.equal(calls.length, 0)
    })

    it('fails rather than test fewer releases than asked for', async (t) => {
      const { fetchImpl } = answers({ offers: OFFERS.slice(0, 2) })

      await assert.rejects(run(t, { INPUT_COUNT: '3' }, fetchImpl), /Asked for 3 WordPress releases, but .* offers 1: \["7\.1\.5"\]/)
    })

    it('fails on an answer without offers', async (t) => {
      const { fetchImpl } = answers({ error: 'nope' })

      await assert.rejects(run(t, { INPUT_COUNT: '1' }, fetchImpl), /offers 0/)
    })

    it('tries again after a failed request', async (t) => {
      const { fetchImpl, calls } = answers({ status: 503 }, new Error('socket hang up'), { offers: OFFERS })

      const { outputs } = await run(t, { INPUT_COUNT: '1' }, fetchImpl)

      assert.equal(calls.length, 3)
      assert.equal(outputs.versions, '["7.1.5"]')
    })

    it('waits 2s, then 4s, between attempts', async (t) => {
      const { fetchImpl } = answers({ status: 503 }, { status: 503 }, { offers: OFFERS })

      await run(t, { INPUT_COUNT: '1' }, fetchImpl)

      assert.deepEqual(waits, [2000, 4000])
    })

    it('does not wait after the last attempt', async (t) => {
      const { fetchImpl } = answers({ status: 503 })

      await assert.rejects(run(t, { INPUT_COUNT: '1' }, fetchImpl), /failed \(HTTP 503\)/)
      assert.deepEqual(waits, [2000, 4000])
    })

    it('fails once every attempt has failed, naming the last error', async (t) => {
      const { fetchImpl, calls } = answers(new Error('socket hang up'), 'not json', { status: 500 })

      await assert.rejects(run(t, { INPUT_COUNT: '1' }, fetchImpl), /Looking up the WordPress releases .* failed \(HTTP 500\)/)
      assert.equal(calls.length, 3)
    })
  })
})
