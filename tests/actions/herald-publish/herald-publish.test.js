'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  runHeraldPublish,
  readUrl,
  readProduct,
  readStatus,
  readZip,
  readChangelogFile,
  readReleaseDate,
  readApiKey,
} = require('../../../.github/actions/herald-publish/herald-publish.js')
const { coreWithOutputs, recordingFetch } = require('../../support/actions.js')

const BASE = 'https://herald.test'

/** The Herald addresses the action calls for the product `gift-aid` and the version 2.2.2. */
const API = {
  upload: `${BASE}/api/v1/zips/upload`,
  versions: `${BASE}/api/v1/products/gift-aid/versions`,
  version: `${BASE}/api/v1/products/gift-aid/versions/2.2.2`,
}

const ZIP_ID = '11111111-2222-4333-8444-555555555555'
const SHA256 = 'ab'.repeat(32)

/** The ZIP record Herald answers an upload with: it reads the plugin header of what it stores. */
const ZIP_RECORD = {
  id: ZIP_ID,
  sha256: SHA256,
  meta: { kind: 'plugin', top_dir: 'give-gift-aid', main_file: 'give-gift-aid/give-gift-aid.php', version: '2.2.2' },
}

/** The time the tests run at, for the release date of a new version. */
const NOW = new Date('2026-11-30T15:00:00Z')

/** The rules of the common case: a new ZIP, a version the product does not have yet. */
const FRESH = [
  { method: 'POST', path: API.upload, status: 201, body: ZIP_RECORD },
  { method: 'GET', path: API.version, status: 404, body: { error: "version '2.2.2' not found" } },
  { method: 'POST', path: API.versions, status: 201, body: { version: '2.2.2', status: 'draft', zip_id: ZIP_ID } },
  { method: 'PATCH', path: API.version, body: { version: '2.2.2', status: 'published', zip_id: ZIP_ID } },
]

/**
 * The environment the manifest hands the script.
 *
 * @param {object} overrides Inputs to change.
 *
 * @returns {object} The environment.
 */
function publishEnv(overrides = {}) {
  return {
    INPUT_HERALD_URL: BASE,
    INPUT_PRODUCT: 'gift-aid',
    INPUT_VERSION: '2.2.2',
    INPUT_ZIP: 'give-gift-aid.zip',
    INPUT_STATUS: '',
    INPUT_CHANGELOG_FILE: '',
    INPUT_RELEASE_DATE: '',
    INPUT_API_KEY: 'herald-ci-key',
    ...overrides,
  }
}

/**
 * A checkout with the build in it, and any other file a test needs.
 *
 * @param {object} files File contents by path, added to the ZIP.
 *
 * @returns {string} The directory.
 */
function checkoutWith(files = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'herald-publish-'))
  for (const [name, contents] of Object.entries({ 'give-gift-aid.zip': 'PK\u0003\u0004 the build', ...files })) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true })
    fs.writeFileSync(path.join(cwd, name), contents)
  }

  return cwd
}

/**
 * A recording fetch that also keeps the headers of each request.
 *
 * @param {object[]} rules Passed to recordingFetch.
 *
 * @returns {{fetch: Function, requests: object[], headers: object[]}} The fetch and what it recorded.
 */
function heraldFetch(rules) {
  const { fetch, requests } = recordingFetch(rules)
  const headers = []

  return {
    fetch: (url, options = {}) => {
      headers.push(options.headers)

      return fetch(url, options)
    },
    requests,
    headers,
  }
}

/**
 * Each request as `METHOD path`, for asserting what the action asked Herald.
 *
 * @param {object[]} requests The requests the fetch recorded.
 *
 * @returns {string[]} One line per request.
 */
function calls(requests) {
  return requests.map((request) => `${request.method} ${request.url.replace(BASE, '')}`)
}

describe('herald-publish', () => {
  describe('reading the inputs', () => {
    it('takes an HTTPS address and drops the trailing slash', () => {
      assert.strictEqual(readUrl(' https://herald.example.com/ '), 'https://herald.example.com')
    })

    it('refuses an address that would send the key in the clear', () => {
      assert.throws(() => readUrl('http://herald.example.com'), /not HTTPS.*Nothing was published to Herald/)
    })

    it('takes plain HTTP for a Herald on the same machine', () => {
      assert.strictEqual(readUrl('http://localhost:3000'), 'http://localhost:3000')
    })

    it('refuses an address with credentials or a query', () => {
      assert.throws(() => readUrl('https://user:pass@herald.example.com'), /address only/)
      assert.throws(() => readUrl('https://herald.example.com/?key=1'), /address only/)
    })

    it('refuses an empty address and one that is not a URL', () => {
      assert.throws(() => readUrl(''), /No herald-url was given/)
      assert.throws(() => readUrl('herald'), /is not a URL/)
    })

    it('refuses a product that is not a slug', () => {
      assert.strictEqual(readProduct(' gift-aid '), 'gift-aid')
      assert.throws(() => readProduct(''), /No product was given/)
      assert.throws(() => readProduct('gift-aid/versions'), /is not a Herald slug/)
      assert.throws(() => readProduct('gift aid'), /is not a Herald slug/)
    })

    it('publishes by default and refuses a status Herald does not have', () => {
      assert.strictEqual(readStatus(''), 'published')
      assert.strictEqual(readStatus('Review'), 'review')
      assert.throws(() => readStatus('live'), /is not one of draft, review, published/)
    })

    it('refuses a zip that is missing, empty or not a .zip', () => {
      const cwd = checkoutWith({ 'empty.zip': '', 'build.tar': 'x' })

      assert.strictEqual(readZip('give-gift-aid.zip', cwd).name, 'give-gift-aid.zip')
      assert.throws(() => readZip('', cwd), /No zip was given/)
      assert.throws(() => readZip('build.tar', cwd), /is not a \.zip file/)
      assert.throws(() => readZip('missing.zip', cwd), /is not a file in the checkout/)
      assert.throws(() => readZip('empty.zip', cwd), /is empty/)
    })

    it('reads the changelog entries, one per line', () => {
      const cwd = checkoutWith({ 'entries.txt': '* Fix - One thing.\r\n\n* New - Another thing.\n' })

      assert.strictEqual(readChangelogFile('entries.txt', cwd), '* Fix - One thing.\n* New - Another thing.')
      assert.strictEqual(readChangelogFile('', cwd), null)
    })

    it('refuses a changelog with a version header, and one with no entry', () => {
      const cwd = checkoutWith({ 'header.txt': '= [2.2.2] 2026-11-25 =\n\n* Fix - One thing.\n', 'blank.txt': '\n\n' })

      assert.throws(() => readChangelogFile('header.txt', cwd), /a line that is not an entry: '= \[2\.2\.2\] 2026-11-25 ='/)
      assert.throws(() => readChangelogFile('blank.txt', cwd), /has no entry/)
      assert.throws(() => readChangelogFile('missing.txt', cwd), /is not a file in the checkout/)
    })

    it('reads a release date and refuses one that is not a calendar date', () => {
      assert.strictEqual(readReleaseDate('2026-11-25'), '2026-11-25T00:00:00Z')
      assert.strictEqual(readReleaseDate(''), null)
      assert.throws(() => readReleaseDate('2026-02-30'), /is not a date as YYYY-MM-DD/)
      assert.throws(() => readReleaseDate('25/11/2026'), /is not a date as YYYY-MM-DD/)
    })

    it('refuses a missing key and one with whitespace inside', () => {
      assert.strictEqual(readApiKey(' herald-ci-key\n'), 'herald-ci-key')
      assert.throws(() => readApiKey(''), /No api-key was given/)
      assert.throws(() => readApiKey('herald ci key'), /holds whitespace/)
    })

    it('calls nothing when an input is wrong', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch(FRESH)

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv({ INPUT_STATUS: 'live' }), fetch, cwd: checkoutWith(), now: NOW }),
        /is not one of draft, review, published/
      )
      assert.deepStrictEqual(requests, [])
    })
  })

  describe('a version the product does not have yet', () => {
    it('uploads the ZIP, creates the version and publishes it', async (t) => {
      const { core, outputs, summary, logged } = await coreWithOutputs(t)
      const { fetch, requests, headers } = heraldFetch(FRESH)

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(calls(requests), [
        'POST /api/v1/zips/upload',
        'GET /api/v1/products/gift-aid/versions/2.2.2',
        'POST /api/v1/products/gift-aid/versions',
        'PATCH /api/v1/products/gift-aid/versions/2.2.2',
      ])
      assert.strictEqual(requests[0].body.get('file').name, 'give-gift-aid.zip')
      assert.deepStrictEqual(requests[2].body, { version: '2.2.2', zip_id: ZIP_ID, release_date: '2026-11-30T00:00:00Z' })
      assert.deepStrictEqual(requests[3].body, { zip_id: ZIP_ID, status: 'published' })
      assert.ok(headers.every((sent) => sent.authorization === 'Bearer herald-ci-key'))
      assert.deepStrictEqual(outputs(), { 'zip-id': ZIP_ID, sha256: SHA256, status: 'published', created: 'true' })
      assert.match(summary(), /`gift-aid` 2\.2\.2 is published, created with the ZIP/)
      assert.match(logged(), /Uploaded give-gift-aid\.zip as 11111111/)
    })

    it('sends the changelog and the release date it was given', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch(FRESH)
      const cwd = checkoutWith({ 'entries.txt': '* Fix - One thing.\n' })

      await runHeraldPublish({
        core,
        env: publishEnv({ INPUT_CHANGELOG_FILE: 'entries.txt', INPUT_RELEASE_DATE: '2026-11-25', INPUT_STATUS: 'review' }),
        fetch,
        cwd,
        now: NOW,
      })

      assert.strictEqual(requests[2].body.release_date, '2026-11-25T00:00:00Z')
      assert.deepStrictEqual(requests[3].body, {
        zip_id: ZIP_ID,
        status: 'review',
        changelog: '* Fix - One thing.',
        release_date: '2026-11-25T00:00:00Z',
      })
    })

    it('goes on to the update when another run created the version first', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        FRESH[0],
        FRESH[1],
        { method: 'POST', path: API.versions, status: 400, body: { error: 'this version already exists for the product' } },
        FRESH[3],
      ])

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.strictEqual(calls(requests).at(-1), 'PATCH /api/v1/products/gift-aid/versions/2.2.2')
      assert.strictEqual(outputs().created, 'false')
    })
  })

  describe('a version the product already has', () => {
    it('updates it without creating another, and leaves its release date alone', async (t) => {
      const { core, outputs, summary } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        FRESH[0],
        { method: 'GET', path: API.version, body: { version: '2.2.2', status: 'published', zip_id: 'older-zip' } },
        FRESH[3],
      ])

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(calls(requests), [
        'POST /api/v1/zips/upload',
        'GET /api/v1/products/gift-aid/versions/2.2.2',
        'PATCH /api/v1/products/gift-aid/versions/2.2.2',
      ])
      assert.deepStrictEqual(requests[2].body, { zip_id: ZIP_ID, status: 'published' })
      assert.strictEqual(outputs().created, 'false')
      assert.match(summary(), /is published, updated with the ZIP/)
    })

    it('reuses a ZIP Herald already holds', async (t) => {
      const { core, outputs, logged } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        { method: 'POST', path: API.upload, status: 400, body: { error: `a ZIP with this content already exists (id: ${ZIP_ID})` } },
        { method: 'GET', path: API.version, body: { version: '2.2.2', status: 'draft', zip_id: ZIP_ID } },
        FRESH[3],
      ])

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(requests[2].body, { zip_id: ZIP_ID, status: 'published' })
      assert.deepStrictEqual(outputs(), { 'zip-id': ZIP_ID, sha256: '', status: 'published', created: 'false' })
      assert.match(logged(), /already holds give-gift-aid\.zip as 11111111.*reusing it/)
    })
  })

  describe('what stops it', () => {
    it('refuses a ZIP whose plugin header holds another version', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const recurring = { ...ZIP_RECORD, meta: { ...ZIP_RECORD.meta, main_file: 'give-recurring/give-recurring.php', version: '2.20.5' } }
      const { fetch, requests } = heraldFetch([{ method: 'POST', path: API.upload, status: 201, body: recurring }, ...FRESH.slice(1)])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /is version 2\.20\.5 \(give-recurring\/give-recurring\.php\), not 2\.2\.2.*no version of gift-aid was changed/s
      )
      assert.deepStrictEqual(calls(requests), ['POST /api/v1/zips/upload'])
      assert.deepStrictEqual(outputs(), {})
    })

    it('stops at an upload Herald refuses', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([{ method: 'POST', path: API.upload, status: 401, body: { error: 'invalid API key' } }])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Uploading give-gift-aid\.zip to Herald failed \(HTTP 401: invalid API key\)\. Nothing was published to Herald/
      )
      assert.deepStrictEqual(calls(requests), ['POST /api/v1/zips/upload'])
    })

    it('says so when Herald does not answer', async (t) => {
      const { core } = await coreWithOutputs(t)
      const fetch = async () => {
        throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND herald.test') })
      }

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /failed \(no answer: getaddrinfo ENOTFOUND herald\.test\)/
      )
    })

    it('names the product when Herald does not have it', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        FRESH[0],
        FRESH[1],
        { method: 'POST', path: API.versions, status: 404, body: { error: "product 'gift-aid' not found" } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Creating gift-aid 2\.2\.2 in Herald failed \(HTTP 404: product 'gift-aid' not found\)\. The ZIP is in Herald as 11111111/
      )
    })

    it('says a new version stayed a draft when the update is refused', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        ...FRESH.slice(0, 3),
        { method: 'PATCH', path: API.version, status: 500, body: { error: 'database error' } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Updating gift-aid 2\.2\.2 in Herald failed \(HTTP 500: database error\)\. The version was created as a draft.*it is not published/
      )
      assert.deepStrictEqual(outputs(), {})
    })

    it('says an existing version is as it was when the update is refused', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        FRESH[0],
        { method: 'GET', path: API.version, body: { version: '2.2.2', status: 'published', zip_id: 'older-zip' } },
        { method: 'PATCH', path: API.version, status: 403, body: { error: 'forbidden' } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /failed \(HTTP 403: forbidden\)\. The version is as it was/
      )
    })
  })
})
