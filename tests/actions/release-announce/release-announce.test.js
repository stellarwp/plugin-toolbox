'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { run, readEntry, buildMessage } = require('../../../.github/actions/release-announce/release-announce.js')
const { coreWithOutputs, recordingFetch } = require('../../support/actions.js')

const WEBHOOK = 'https://hooks.slack.com/services/T0/B0/x'

const README = `=== Give ===

== Description ==

= 4.17.0 is a heading, not an entry =

== Changelog ==
= [4.17.0.1] 2026-12-11 =

* Security - Improved how settings are saved.

= [4.17.0] 2026-12-10 =

* Enhancement - Faster lists.

* Fix - Resolved an issue where a <b> & c broke.

= 4.16.2: November 5th, 2026 =

* Fix - An older entry.

== Upgrade Notice ==

Not part of any entry.
`

/** A checkout holding the given files, as a directory under the system temp. */
function checkout(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-announce-'))

  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), contents)
  }

  return dir
}

describe('release-announce', () => {
  describe('readEntry', () => {
    it('reads a bracketed entry, without its blank lines', () => {
      assert.equal(readEntry(README, '4.17.0'), '* Enhancement - Faster lists.\n* Fix - Resolved an issue where a <b> & c broke.')
    })

    it('does not take the entry of 4.17.0.1 for 4.17.0, or the other way round', () => {
      assert.equal(readEntry(README, '4.17.0.1'), '* Security - Improved how settings are saved.')
    })

    it('reads an entry in the older `= version: date =` form', () => {
      assert.equal(readEntry(README, '4.16.2'), '* Fix - An older entry.')
    })

    it('stops at a section header after the last entry', () => {
      assert.doesNotMatch(readEntry(README, '4.16.2'), /Upgrade Notice|Not part/)
    })

    it('searches only the Changelog section when there is one', () => {
      assert.equal(readEntry('= 1.0 =\n\nnot this\n\n== Changelog ==\n= 2.0 =\n* this', '1.0'), '')
    })

    it('reads a changelog file that has no Changelog section', () => {
      assert.equal(readEntry('= 1.0 =\n\n* only entry\n', '1.0'), '* only entry')
    })

    it('gives nothing for a version with no entry, or no file', () => {
      assert.equal(readEntry(README, '9.9.9'), '')
      assert.equal(readEntry(null, '4.17.0'), '')
    })

    it('reads Windows line endings', () => {
      assert.equal(readEntry('= [1.0] x =\r\n\r\n* a\r\n', '1.0'), '* a')
    })

    it('does not take a prerelease entry for the stable version', () => {
      assert.equal(readEntry('== Changelog ==\n= [1.0-beta.1] x =\n* beta\n= [1.0] y =\n* stable', '1.0'), '* stable')
    })

    it('does not search past the Changelog section', () => {
      assert.equal(readEntry('== Changelog ==\n= 2.0 =\n* two\n== Upgrade Notice ==\n= 1.0 =\n* notice', '1.0'), '')
    })
  })

  describe('buildMessage', () => {
    const base = { name: 'give', emoji: ':givewp:', version: '1.0', entry: '* a < b', releaseUrl: 'https://r' }

    it('puts the emoji, the entry in a code block and the link', () => {
      assert.equal(
        buildMessage(base),
        ':givewp: *give 1.0 has just been released! 🎉*\n```\n* a &lt; b\n```\n<https://r|View the release and its pull requests>'
      )
    })

    it('leaves out the emoji and the code block when they are empty', () => {
      assert.equal(
        buildMessage({ ...base, emoji: '', entry: '' }),
        '*give 1.0 has just been released! 🎉*\n<https://r|View the release and its pull requests>'
      )
    })
  })

  describe('run', () => {
    function env(overrides = {}) {
      return {
        INPUT_WEBHOOK: WEBHOOK,
        INPUT_VERSION: 'v4.17.0',
        INPUT_RELEASE_URL: 'https://github.com/o/r/releases/tag/4.17.0',
        INPUT_NAME: 'give',
        INPUT_EMOJI: ':givewp:',
        INPUT_CHANGELOG_FILE: '',
        INPUT_WORKING_DIRECTORY: checkout({ 'readme.txt': README }),
        ...overrides,
      }
    }

    it('posts the message as JSON and sets posted=true', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const { fetch, requests } = recordingFetch([{ method: 'POST', path: WEBHOOK, status: 200 }])

      await run({ core, env: env(), fetchImpl: fetch })

      assert.equal(requests.length, 1)
      assert.match(requests[0].body.text, /^:givewp: \*give 4\.17\.0 has just been released/)
      assert.match(requests[0].body.text, /\* Enhancement - Faster lists\./)
      assert.equal(outputs().posted, 'true')
    })

    it('reads the changelog-file input', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = recordingFetch([{ method: 'POST', path: WEBHOOK }])

      const dir = checkout({ 'changelog.txt': '= 4.17.0 =\n* from changelog.txt' })
      await run({ core, env: env({ INPUT_CHANGELOG_FILE: 'changelog.txt', INPUT_WORKING_DIRECTORY: dir }), fetchImpl: fetch })

      assert.match(requests[0].body.text, /from changelog\.txt/)
    })

    it('posts without an entry, and warns, when the readme has none', async (t) => {
      const { core, outputs, logged } = await coreWithOutputs(t)
      const { fetch, requests } = recordingFetch([{ method: 'POST', path: WEBHOOK }])

      await run({ core, env: env({ INPUT_VERSION: '9.9.9' }), fetchImpl: fetch })

      assert.doesNotMatch(requests[0].body.text, /```/)
      assert.match(logged(), /::warning::readme\.txt has no changelog entry for 9\.9\.9/)
      assert.equal(outputs().posted, 'true')
    })

    it('warns rather than failing when Slack refuses the post', async (t) => {
      const { core, outputs, logged } = await coreWithOutputs(t)
      const { fetch } = recordingFetch([{ method: 'POST', path: WEBHOOK, status: 404, body: 'no_service' }])

      await run({ core, env: env(), fetchImpl: fetch })

      assert.match(logged(), /::warning::Slack answered 404/)
      assert.equal(outputs().posted, 'false')
    })

    it('warns rather than failing when the network fails', async (t) => {
      const { core, outputs, logged } = await coreWithOutputs(t)
      const fetch = async () => {
        throw new Error('getaddrinfo ENOTFOUND')
      }

      await run({ core, env: env(), fetchImpl: fetch })

      assert.match(logged(), /::warning::The announcement could not be sent: getaddrinfo ENOTFOUND/)
      assert.equal(outputs().posted, 'false')
    })

    it('warns and posts nothing when an input is missing or the version is not one', async (t) => {
      const { core, outputs, logged, summary } = await coreWithOutputs(t)
      const { fetch, requests } = recordingFetch()

      for (const [key, value, message] of [
        ['INPUT_WEBHOOK', '', /::warning::No webhook/],
        ['INPUT_RELEASE_URL', ' ', /::warning::No release-url/],
        ['INPUT_NAME', '', /::warning::No name/],
        ['INPUT_VERSION', 'v4.17.0-beta.1', /::warning::'4\.17\.0-beta\.1' is not a version this action can announce/],
      ]) {
        await run({ core, env: env({ [key]: value }), fetchImpl: fetch })
        assert.match(logged(), message)
        assert.equal(outputs().posted, 'false')
      }

      assert.equal(requests.length, 0)
      assert.match(summary(), /Slack announcement:\*\* not posted/)
    })

    it('posts an entry passed in, without reading a file', async (t) => {
      const { core, summary } = await coreWithOutputs(t)
      const { fetch, requests } = recordingFetch([{ method: 'POST', path: WEBHOOK }])

      await run({ core, env: env({ INPUT_ENTRY: '* From the changelogger.', INPUT_WORKING_DIRECTORY: '/does/not/exist' }), fetchImpl: fetch })

      assert.match(requests[0].body.text, /From the changelogger/)
      assert.match(summary(), /Slack announcement:\*\* posted/)
    })

    it('gives the post a deadline', async (t) => {
      const { core } = await coreWithOutputs(t)
      let signal
      const fetch = async (url, init) => {
        signal = init.signal
        return new Response('ok')
      }

      await run({ core, env: env(), fetchImpl: fetch })

      assert.ok(signal instanceof AbortSignal)
    })
  })
})
