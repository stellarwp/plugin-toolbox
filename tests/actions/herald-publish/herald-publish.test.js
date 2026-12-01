'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const {
  runHeraldPublish,
  validateVersion,
  readUrl,
  readProductSlug,
  readStatus,
  readZip,
  readChangelogFile,
  entriesOnly,
  readZipVersion,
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

/** The page of the Herald dashboard that lists the product's versions, newest first. */
const VERSIONS_URL = `${BASE}/admin/products/gift-aid/versions`
const SHA256 = 'ab'.repeat(32)

/** The ZIP record Herald answers an upload with: it reads the plugin header of what it stores. */
const ZIP_RECORD = {
  id: ZIP_ID,
  sha256: SHA256,
  meta: { kind: 'plugin', top_dir: 'give-gift-aid', main_file: 'give-gift-aid/give-gift-aid.php', version: '2.2.2' },
}

/**
 * The version Herald answers a create with. It fills the changelog and the release date from the
 * entry of that version in the ZIP's changelog.txt or readme.txt, and the changelog comes with a
 * header line.
 */
const CREATED = {
  version: '2.2.2',
  status: 'draft',
  zip_id: ZIP_ID,
  changelog: '= 2.2.2 | 2026-11-25 =\n* Fix - One thing.\n* New - Another thing.',
  release_date: '2026-11-25T00:00:00Z',
}

/** The time the tests run at, for the release date of a version Herald found no date for. */
const NOW = new Date('2026-11-30T15:00:00Z')

/** The rules of the common case: a new ZIP, a version the product does not have yet. */
const FRESH = [
  { method: 'POST', path: API.upload, status: 201, body: ZIP_RECORD },
  { method: 'GET', path: API.version, status: 404, body: { error: "version '2.2.2' not found" } },
  { method: 'POST', path: API.versions, status: 201, body: CREATED },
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
    INPUT_PRODUCT_SLUG: 'gift-aid',
    INPUT_VERSION: '2.2.2',
    INPUT_ZIP: 'give-gift-aid.zip',
    INPUT_STATUS: '',
    INPUT_CHANGELOG_FILE: '',
    INPUT_API_KEY: 'herald-ci-key',
    ...overrides,
  }
}

/**
 * Builds a zip in memory, as `zip` writes it: a local header and the data per file, then the
 * central directory and its end record.
 *
 * @param {object}  files               File contents by path inside the zip.
 * @param {object}  options
 * @param {boolean} options.deflate     Whether the files are compressed (method 8) or stored (method 0).
 * @param {boolean} options.descriptors Whether the sizes come after the data, as a tool that writes
 *                                      to a stream leaves them: the local header holds zeros.
 * @param {string}  options.comment     The archive comment, written after the end record.
 * @param {number}  options.method      The compression method the headers name, when it is not the
 *                                      one the data was written with.
 *
 * @returns {Buffer} The zip.
 */
function zipOf(files, { deflate = true, descriptors = false, comment = '', method = deflate ? 8 : 0 } = {}) {
  const locals = []
  const directory = []
  let offset = 0

  for (const [name, contents] of Object.entries(files)) {
    const raw = Buffer.from(contents)
    const data = deflate ? zlib.deflateRawSync(raw) : raw
    const file = Buffer.from(name)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(descriptors ? 8 : 0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(descriptors ? 0 : data.length, 18)
    local.writeUInt32LE(descriptors ? 0 : raw.length, 22)
    local.writeUInt16LE(file.length, 26)
    locals.push(local, file, data)

    const descriptor = Buffer.alloc(descriptors ? 16 : 0)
    if (descriptors) {
      descriptor.writeUInt32LE(0x08074b50, 0)
      descriptor.writeUInt32LE(data.length, 8)
      descriptor.writeUInt32LE(raw.length, 12)
      locals.push(descriptor)
    }

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(descriptors ? 8 : 0, 8)
    entry.writeUInt16LE(method, 10)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(raw.length, 24)
    entry.writeUInt16LE(file.length, 28)
    entry.writeUInt32LE(offset, 42)
    directory.push(entry, file)

    offset += 30 + file.length + data.length + descriptor.length
  }

  const central = Buffer.concat(directory)
  const note = Buffer.from(comment)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(note.length, 20)

  return Buffer.concat([...locals, central, end, note])
}

/**
 * The files of the plugin at a version: a readme, a `.php` beside the main file and one in a
 * folder, neither of them the plugin's, and the main file with its header.
 *
 * @param {string} version The version in the plugin header.
 *
 * @returns {object} File contents by path inside the zip.
 */
function pluginFiles(version = '2.2.2') {
  return {
    'give-gift-aid/readme.txt': `=== Gift Aid ===\nStable tag: ${version}\n`,
    'give-gift-aid/includes/version.php': "<?php\n/**\n * Version: 0.0.1\n */\n",
    'give-gift-aid/uninstall.php': "<?php\n/**\n * Version: 0.0.2\n */\n",
    'give-gift-aid/give-gift-aid.php': `<?php\n/**\n * Plugin Name: Give - Gift Aid\n * Version:     ${version}\n */\n`,
  }
}

/**
 * The zip of the plugin at a version.
 *
 * @param {string} version The version in the plugin header.
 *
 * @returns {Buffer} The zip.
 */
function pluginZip(version = '2.2.2') {
  return zipOf(pluginFiles(version))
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
  for (const [name, contents] of Object.entries({ 'give-gift-aid.zip': pluginZip(), ...files })) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true })
    fs.writeFileSync(path.join(cwd, name), contents)
  }

  return cwd
}

/**
 * A recording fetch that also keeps the options of each request.
 *
 * @param {object[]} rules Passed to recordingFetch.
 *
 * @returns {{fetch: Function, requests: object[], sent: object[]}} The fetch and what it recorded.
 */
function heraldFetch(rules) {
  const { fetch, requests } = recordingFetch(rules)
  const sent = []

  return {
    fetch: (url, options = {}) => {
      sent.push(options)

      return fetch(url, options)
    },
    requests,
    sent,
  }
}

/**
 * The rules of a version Herald answers the create with, and the update that publishes it.
 *
 * @param {object} created Fields to change in what the create answers.
 *
 * @returns {object[]} The rules.
 */
function freshWith(created) {
  return [FRESH[0], FRESH[1], { method: 'POST', path: API.versions, status: 201, body: { ...CREATED, ...created } }, FRESH[3]]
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

    it('refuses an address that would send the key unencrypted', () => {
      assert.throws(() => readUrl('http://herald.example.com'), /is not HTTPS, so the API key would be sent unencrypted\. Nothing was published to Herald/)
    })

    it('takes plain HTTP for a Herald on the same machine', () => {
      assert.strictEqual(readUrl('http://localhost:3000'), 'http://localhost:3000')
      assert.strictEqual(readUrl('http://127.0.0.1:3000'), 'http://127.0.0.1:3000')
      assert.strictEqual(readUrl('http://[::1]:3000'), 'http://[::1]:3000')
    })

    it('refuses an address with credentials or a query', () => {
      assert.throws(() => readUrl('https://user:pass@herald.example.com'), /address only/)
      assert.throws(() => readUrl('https://herald.example.com/?key=1'), /address only/)
    })

    it('links the versions page of the product, and encodes a slug that needs it', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const product = 'gift aid'.replace(' ', '%')
      const base = `${BASE}/api/v1/products/${encodeURIComponent(product)}/versions`
      const { fetch } = heraldFetch([
        FRESH[0],
        { method: 'GET', path: `${base}/2.2.2`, status: 404, body: { error: "version '2.2.2' not found" } },
        { method: 'POST', path: base, status: 201, body: CREATED },
        { method: 'PATCH', path: `${base}/2.2.2`, body: { version: '2.2.2', status: 'published', zip_id: ZIP_ID } },
      ])

      await runHeraldPublish({ core, env: publishEnv({ INPUT_PRODUCT_SLUG: product }), fetch, cwd: checkoutWith(), now: NOW })

      assert.strictEqual(outputs()['versions-url'], `${BASE}/admin/products/gift%25aid/versions`)
    })

    it('shows a slug with Markdown in it as it is written in the summary link', async (t) => {
      const { core, summary } = await coreWithOutputs(t)
      const product = 'gift_aid]'
      const base = `${BASE}/api/v1/products/${encodeURIComponent(product)}/versions`
      const { fetch } = heraldFetch([
        FRESH[0],
        { method: 'GET', path: `${base}/2.2.2`, status: 404, body: { error: "version '2.2.2' not found" } },
        { method: 'POST', path: base, status: 201, body: CREATED },
        { method: 'PATCH', path: `${base}/2.2.2`, body: { version: '2.2.2', status: 'published', zip_id: ZIP_ID } },
      ])

      await runHeraldPublish({ core, env: publishEnv({ INPUT_PRODUCT_SLUG: product }), fetch, cwd: checkoutWith(), now: NOW })

      assert.match(summary(), /^- \*\*Herald:\*\* \[gift\\_aid\\\] 2\.2\.2\]\(https:\/\/herald\.test\/admin\/products\/gift_aid%5D\/versions\) is published/)
    })

    it('refuses an empty address and one that is not a URL', () => {
      assert.throws(() => readUrl(''), /No herald-url was given: pass the address of the Herald instance to publish to/)
      assert.throws(() => readUrl('herald'), /is not a URL/)
    })

    it('refuses a product slug that is empty or holds a space or a URL delimiter', () => {
      assert.strictEqual(readProductSlug(' gift-aid '), 'gift-aid')
      assert.throws(() => readProductSlug(''), /No product-slug was given: pass the slug of the product in Herald/)
      assert.throws(() => readProductSlug('gift-aid/versions'), /product-slug 'gift-aid\/versions' is not a Herald slug/)
      assert.throws(() => readProductSlug('gift aid'), /product-slug 'gift aid' is not a Herald slug/)
    })

    it('refuses a product slug that would change the path of the request', () => {
      assert.throws(() => readProductSlug('..'), /product-slug '\.\.' is not a Herald slug: \. and \.\. change the path of the request\. Nothing was published to Herald/)
      assert.throws(() => readProductSlug('.'), /product-slug '\.' is not a Herald slug: \. and \.\. change the path of the request/)
      assert.strictEqual(readProductSlug('gift.aid'), 'gift.aid')
    })

    it('gets every input of the manifest under the name the script reads', () => {
      const directory = path.join(__dirname, '../../../.github/actions/herald-publish')
      const manifest = fs.readFileSync(path.join(directory, 'action.yml'), 'utf8')
      const script = fs.readFileSync(path.join(directory, 'herald-publish.js'), 'utf8')

      const inputs = manifest.slice(manifest.indexOf('\ninputs:'), manifest.indexOf('\noutputs:'))
      const declared = [...inputs.matchAll(/^  ([a-z-]+):$/gm)].map((match) => match[1])
      const handed = [...manifest.matchAll(/^ +(INPUT_[A-Z_]+): \$\{\{ inputs\.([a-z-]+) \}\}$/gm)].map((match) => [match[1], match[2]])
      const read = [...new Set([...script.matchAll(/env\.(INPUT_[A-Z_]+)/g)].map((match) => match[1]))]

      assert.ok(declared.includes('product-slug'))
      assert.deepStrictEqual(handed.map(([, input]) => input).sort(), [...declared].sort())
      assert.deepStrictEqual(handed.map(([name]) => name).sort(), read.sort())
      for (const [name, input] of handed) {
        assert.strictEqual(name, `INPUT_${input.toUpperCase().replaceAll('-', '_')}`)
      }
    })

    it('publishes by default and refuses a status Herald does not have', () => {
      assert.strictEqual(readStatus(''), 'published')
      assert.strictEqual(readStatus('Review'), 'review')
      assert.throws(() => readStatus('live'), /is not one of draft, review, published/)
    })

    it('reads the name and the bytes of the zip, and refuses one that is missing, empty or not a .zip', () => {
      const cwd = checkoutWith({ 'empty.zip': '', 'build.tar': 'x' })

      assert.deepStrictEqual(readZip('give-gift-aid.zip', cwd), { name: 'give-gift-aid.zip', data: pluginZip() })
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

    it('takes the version header out of a changelog and keeps the entries', () => {
      assert.strictEqual(entriesOnly('= 2.2.2 | 2026-11-25 =\r\n* Fix - One thing.\r\n* New - Another thing.'), '* Fix - One thing.\n* New - Another thing.')
      assert.strictEqual(entriesOnly('= 2.2.2 =\n\n* Fix - One thing.'), '* Fix - One thing.')
    })

    it('has nothing to change in a changelog with no header or with no text', () => {
      assert.strictEqual(entriesOnly('* Fix - One thing.'), null)
      assert.strictEqual(entriesOnly('* Fix - One thing.\r\n* New - Another thing.\r\n'), null)
      assert.strictEqual(entriesOnly(''), null)
      assert.strictEqual(entriesOnly(undefined), null)
    })

    it('leaves a changelog with nothing but the header empty', () => {
      assert.strictEqual(entriesOnly('= 2.2.2 | 2026-11-25 ='), '')
    })

    it('reads the version in the plugin header of a zip, compressed or stored', () => {
      assert.deepStrictEqual(readZipVersion(pluginZip('2.2.2')), { file: 'give-gift-aid/give-gift-aid.php', version: '2.2.2' })

      const stored = zipOf({ 'my-plugin/my-plugin.php': '<?php\n// Plugin Name: Mine\n// Version: 4.17.0.1\n' }, { deflate: false })
      assert.deepStrictEqual(readZipVersion(stored), { file: 'my-plugin/my-plugin.php', version: '4.17.0.1' })
    })

    it('reads the version of a zip with an archive comment, as git archive writes it', () => {
      const commented = zipOf(pluginFiles('2.2.2'), { comment: '3870a4f0d1c2b3a4958677665544332211009988' })

      assert.deepStrictEqual(readZipVersion(commented), { file: 'give-gift-aid/give-gift-aid.php', version: '2.2.2' })
    })

    it('reads the version of a zip whose sizes come after the data, as a streamed zip has them', () => {
      const streamed = zipOf(pluginFiles('2.2.2'), { descriptors: true })

      assert.deepStrictEqual(readZipVersion(streamed), { file: 'give-gift-aid/give-gift-aid.php', version: '2.2.2' })
    })

    it('reads no version from a zip64 archive', () => {
      const zip64 = pluginZip('2.2.2')
      // What `zip -fz` writes: the offset of the directory is in another record, and this marker
      // takes its place in the end record.
      zip64.writeUInt32LE(0xffffffff, zip64.length - 22 + 16)

      assert.strictEqual(readZipVersion(zip64), null)
    })

    it('reads the version as WordPress does, without a comment that closes on the same line', () => {
      const closed = zipOf({ 'my-plugin/my-plugin.php': '<?php\n/*\n * Plugin Name: Mine\n * Version: 2.2.2*/\n' })
      const tag = zipOf({ 'my-plugin/my-plugin.php': '<?php // Loader\n// Plugin Name: Mine\n// Version: 2.2.2 ?>\n' })

      assert.deepStrictEqual(readZipVersion(closed), { file: 'my-plugin/my-plugin.php', version: '2.2.2' })
      assert.deepStrictEqual(readZipVersion(tag), { file: 'my-plugin/my-plugin.php', version: '2.2.2' })
    })

    it('reads everything after Version as the version, as WordPress does', () => {
      const beta = zipOf({ 'my-plugin/my-plugin.php': '<?php\n// Plugin Name: Mine\n// Version: 2.2.2 beta\n' })

      assert.deepStrictEqual(readZipVersion(beta), { file: 'my-plugin/my-plugin.php', version: '2.2.2 beta' })
    })

    it('reads the version of a theme from its style.css', () => {
      const theme = zipOf({ 'my-theme/functions.php': '<?php\n', 'my-theme/style.css': '/*\nTheme Name: Mine\nVersion: 1.4.0\n*/\n' })

      assert.deepStrictEqual(readZipVersion(theme), { file: 'my-theme/style.css', version: '1.4.0' })
    })

    it('reads no version from a file that is not a zip, or a zip with no plugin header', () => {
      assert.strictEqual(readZipVersion(Buffer.from('PK\u0003\u0004 not a zip')), null)
      assert.strictEqual(readZipVersion(zipOf({ 'my-plugin/readme.txt': 'Stable tag: 1.0.0\n' })), null)
      assert.strictEqual(readZipVersion(zipOf({ 'my-plugin/includes/deep.php': '<?php\n// Plugin Name: Deep\n// Version: 9.9.9\n' })), null)
    })

    it('reads no version from a main file compressed with a method other than deflate', () => {
      // The bytes are the file as it is, under the method number of bzip2: reading them as stored
      // would find the header.
      const bzip2 = zipOf({ 'my-plugin/my-plugin.php': '<?php\n// Plugin Name: Mine\n// Version: 4.17.0\n' }, { deflate: false, method: 12 })

      assert.strictEqual(readZipVersion(bzip2), null)
    })

    it('refuses a version that is not three or four numeric parts', () => {
      // The rule and its messages are the ones release-merge and release-publish use, closed by
      // this action's own line. Nothing in them is about a tag: Herald has none.
      assert.throws(
        () => validateVersion('2.2.2-rc.1'),
        (error) => {
          assert.match(error.message, /'2\.2\.2-rc\.1' is not a version this action can release\. It takes three or four numeric parts.*Nothing was published to Herald\.$/)
          assert.doesNotMatch(error.message, /\btag\b/)

          return true
        }
      )
      assert.throws(() => validateVersion(''), /No version was given.*Nothing was published to Herald\.$/)
      assert.strictEqual(validateVersion(' 2.2.2.1 '), '2.2.2.1')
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
      const { fetch, requests, sent } = heraldFetch(FRESH)

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(calls(requests), [
        'GET /api/v1/products/gift-aid/versions/2.2.2',
        'POST /api/v1/zips/upload',
        'POST /api/v1/products/gift-aid/versions',
        'PATCH /api/v1/products/gift-aid/versions/2.2.2',
      ])
      assert.strictEqual(requests[1].body.get('file').name, 'give-gift-aid.zip')
      assert.deepStrictEqual(Buffer.from(await requests[1].body.get('file').arrayBuffer()), pluginZip())
      assert.deepStrictEqual(requests[2].body, { version: '2.2.2', zip_id: ZIP_ID })
      assert.deepStrictEqual(requests[3].body, {
        zip_id: ZIP_ID,
        status: 'published',
        changelog: '* Fix - One thing.\n* New - Another thing.',
      })
      assert.ok(sent.every((options) => options.headers.authorization === 'Bearer herald-ci-key'))
      assert.ok(sent.every((options) => options.redirect === 'error'))
      assert.ok(sent.every((options) => options.signal instanceof AbortSignal))
      assert.deepStrictEqual(outputs(), { 'zip-id': ZIP_ID, sha256: SHA256, status: 'published', created: 'true', 'versions-url': VERSIONS_URL })
      assert.strictEqual(
        summary(),
        '- **Herald:** [gift-aid 2.2.2](https://herald.test/admin/products/gift-aid/versions) is published, version created.\n' +
          `  - ZIP: ${ZIP_ID}\n` +
          `  - SHA-256: ${SHA256}\n`
      )
      assert.match(logged(), /gift-aid 2\.2\.2 is published in Herald with the ZIP 11111111.*: https:\/\/herald\.test\/admin\/products\/gift-aid\/versions/)
      assert.match(logged(), /Uploaded give-gift-aid\.zip as 11111111/)
      assert.match(logged(), /Took the version header out of the changelog/)
      assert.match(logged(), /Publishing gift-aid 2\.2\.2 to https:\/\/herald\.test/)
      assert.match(logged(), /::add-mask::herald-ci-key/)
    })

    it('sends the changelog file instead of what Herald read from the ZIP', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        ...FRESH.slice(0, 3),
        { method: 'PATCH', path: API.version, body: { version: '2.2.2', status: 'review', zip_id: ZIP_ID } },
      ])
      const cwd = checkoutWith({ 'entries.txt': '* Fix - From the file.\n' })

      await runHeraldPublish({
        core,
        env: publishEnv({ INPUT_CHANGELOG_FILE: 'entries.txt', INPUT_STATUS: 'review' }),
        fetch,
        cwd,
        now: NOW,
      })

      assert.deepStrictEqual(requests[3].body, { zip_id: ZIP_ID, status: 'review', changelog: '* Fix - From the file.' })
      assert.strictEqual(outputs().status, 'review')
    })

    it('gives today as the release date when Herald found none in the ZIP', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch(freshWith({ changelog: '', release_date: null }))

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(requests[3].body, { zip_id: ZIP_ID, status: 'published', release_date: '2026-11-30T00:00:00Z' })
    })

    it('leaves a changelog that already holds entries only', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch(freshWith({ changelog: '* Fix - One thing.' }))

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(requests[3].body, { zip_id: ZIP_ID, status: 'published' })
    })

    it('empties a changelog that holds nothing but the header', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch(freshWith({ changelog: '= 2.2.2 | 2026-11-25 =' }))

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(requests[3].body, { zip_id: ZIP_ID, status: 'published', changelog: '' })
    })

    it('reads the version another run created first, and corrects it like one of its own', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const missing = { status: 404, body: { error: "version '2.2.2' not found" } }
      const { fetch, requests } = heraldFetch([
        FRESH[0],
        { method: 'GET', path: API.version, responses: [missing, { body: { ...CREATED, release_date: null } }] },
        { method: 'POST', path: API.versions, status: 400, body: { error: 'this version already exists for the product' } },
        FRESH[3],
      ])

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(calls(requests), [
        'GET /api/v1/products/gift-aid/versions/2.2.2',
        'POST /api/v1/zips/upload',
        'POST /api/v1/products/gift-aid/versions',
        'GET /api/v1/products/gift-aid/versions/2.2.2',
        'PATCH /api/v1/products/gift-aid/versions/2.2.2',
      ])
      assert.deepStrictEqual(requests[4].body, {
        zip_id: ZIP_ID,
        status: 'published',
        changelog: '* Fix - One thing.\n* New - Another thing.',
        release_date: '2026-11-30T00:00:00Z',
      })
      assert.strictEqual(outputs().created, 'false')
    })

    it('goes on to the update with a warning when the version another run created cannot be read', async (t) => {
      const { core, outputs, logged } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        FRESH[0],
        FRESH[1],
        { method: 'POST', path: API.versions, status: 400, body: { error: 'this version already exists for the product' } },
        FRESH[3],
      ])

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(requests.at(-1).body, { zip_id: ZIP_ID, status: 'published' })
      assert.strictEqual(outputs().created, 'false')
      assert.match(
        logged(),
        /::warning::Another run created gift-aid 2\.2\.2, and reading it failed \(HTTP 404: version '2\.2\.2' not found\)\. Its changelog header and release date were not corrected: check them in Herald\./
      )
    })
  })

  describe('a version the product already has', () => {
    it('updates it without creating another, and leaves its release date and changelog alone', async (t) => {
      const { core, outputs, summary } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        FRESH[0],
        { method: 'GET', path: API.version, body: { ...CREATED, status: 'published', zip_id: 'older-zip', changelog: '* Fix - One thing.' } },
        FRESH[3],
      ])

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW })

      assert.deepStrictEqual(calls(requests), [
        'GET /api/v1/products/gift-aid/versions/2.2.2',
        'POST /api/v1/zips/upload',
        'PATCH /api/v1/products/gift-aid/versions/2.2.2',
      ])
      assert.deepStrictEqual(requests[2].body, { zip_id: ZIP_ID, status: 'published' })
      assert.strictEqual(outputs().created, 'false')
      assert.match(summary(), /\) is published, version updated\.\n {2}- ZIP: 11111111/)
    })

    it('reuses a ZIP Herald already holds', async (t) => {
      const { core, outputs, logged, summary } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        { method: 'POST', path: API.upload, status: 400, body: { error: `a ZIP with this content already exists (id: ${ZIP_ID})` } },
        { method: 'GET', path: API.version, body: CREATED },
        FRESH[3],
      ])
      const cwd = checkoutWith()

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd, now: NOW })

      // The draft a failed run left behind still has the header Herald wrote: it goes now.
      assert.deepStrictEqual(requests[2].body, {
        zip_id: ZIP_ID,
        status: 'published',
        changelog: '* Fix - One thing.\n* New - Another thing.',
      })
      // Herald answers with the id of the record and no hash. It found the record by the SHA-256
      // of the bytes, so the action shows the hash of the file it sent.
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(path.join(cwd, 'give-gift-aid.zip'))).digest('hex')
      assert.deepStrictEqual(outputs(), { 'zip-id': ZIP_ID, sha256, status: 'published', created: 'false', 'versions-url': VERSIONS_URL })
      assert.ok(logged().includes(`Herald already holds give-gift-aid.zip as ${ZIP_ID} (sha256 ${sha256}): reusing it.`))
      assert.ok(summary().includes(`  - ZIP: ${ZIP_ID}\n  - SHA-256: ${sha256}\n`))
    })
  })

  describe('what stops it', () => {
    it('refuses a ZIP whose plugin header holds another version, before any call', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      // Herald would take these bytes as a ZIP it already holds and say nothing about their version.
      const { fetch, requests } = heraldFetch([
        { method: 'POST', path: API.upload, status: 400, body: { error: `a ZIP with this content already exists (id: ${ZIP_ID})` } },
        ...FRESH.slice(1),
      ])
      const cwd = checkoutWith({ 'give-gift-aid.zip': pluginZip('2.20.5') })

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd, now: NOW }),
        /give-gift-aid\.zip is version 2\.20\.5 \(give-gift-aid\/give-gift-aid\.php\), not 2\.2\.2\. Nothing was published to Herald/
      )
      assert.deepStrictEqual(requests, [])
      assert.deepStrictEqual(outputs(), {})
    })

    it('refuses a ZIP it could not read when Herald reads another version in it', async (t) => {
      const { core } = await coreWithOutputs(t)
      const recurring = { ...ZIP_RECORD, meta: { ...ZIP_RECORD.meta, main_file: 'give-recurring/give-recurring.php', version: '2.20.5' } }
      const { fetch, requests } = heraldFetch([{ method: 'POST', path: API.upload, status: 201, body: recurring }, ...FRESH.slice(1)])
      const cwd = checkoutWith({ 'give-gift-aid.zip': 'PK\u0003\u0004 not a zip the action can read' })

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd, now: NOW }),
        /is version 2\.20\.5 \(give-recurring\/give-recurring\.php\), not 2\.2\.2.*no version of gift-aid was changed/s
      )
      assert.deepStrictEqual(calls(requests), ['GET /api/v1/products/gift-aid/versions/2.2.2', 'POST /api/v1/zips/upload'])
    })

    it('takes the version Herald read without a comment that closes on the same line', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      // Herald gives the rest of the header line as it is, the closing of the comment included.
      const closed = { ...ZIP_RECORD, meta: { ...ZIP_RECORD.meta, version: '2.2.2*/' } }
      const { fetch } = heraldFetch([{ method: 'POST', path: API.upload, status: 201, body: closed }, ...FRESH.slice(1)])
      const cwd = checkoutWith({ 'give-gift-aid.zip': 'PK\u0003\u0004 not a zip the action can read' })

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd, now: NOW })

      assert.strictEqual(outputs().status, 'published')
    })

    it('warns when neither the action nor Herald could read the version of the ZIP', async (t) => {
      const { core, logged } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        { method: 'POST', path: API.upload, status: 400, body: { error: `a ZIP with this content already exists (id: ${ZIP_ID})` } },
        ...FRESH.slice(1),
      ])
      const cwd = checkoutWith({ 'give-gift-aid.zip': 'PK\u0003\u0004 not a zip the action can read' })

      await runHeraldPublish({ core, env: publishEnv(), fetch, cwd, now: NOW })

      assert.match(logged(), /::warning::The version inside give-gift-aid\.zip could not be read, so it was not compared with 2\.2\.2/)
    })

    it('stops before the upload when Herald does not have the product', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        FRESH[0],
        { method: 'GET', path: API.version, status: 404, body: { error: "product 'gift-aid' not found" } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Herald has no product 'gift-aid'.*Nothing was published to Herald/
      )
      assert.deepStrictEqual(calls(requests), ['GET /api/v1/products/gift-aid/versions/2.2.2'])
    })

    it('stops before the upload when Herald says the product is missing without naming it', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([FRESH[0], { method: 'GET', path: API.version, status: 404, body: { error: 'Product not found' } }])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Herald has no product 'gift-aid'.*Nothing was published to Herald/
      )
      assert.deepStrictEqual(calls(requests), ['GET /api/v1/products/gift-aid/versions/2.2.2'])
    })

    it('stops before the upload when Herald refuses the key', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([FRESH[0], { method: 'GET', path: API.version, status: 401, body: { error: 'unauthorized' } }])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Reading gift-aid 2\.2\.2 in Herald failed \(HTTP 401: unauthorized\)\. Nothing was published to Herald/
      )
      assert.deepStrictEqual(calls(requests), ['GET /api/v1/products/gift-aid/versions/2.2.2'])
    })

    it('stops at an upload Herald refuses', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([FRESH[1], { method: 'POST', path: API.upload, status: 400, body: { error: 'ZIP security check failed: too many entries' } }])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Uploading give-gift-aid\.zip to Herald failed \(HTTP 400: ZIP security check failed: too many entries\)\. Nothing was published to Herald/
      )
      assert.deepStrictEqual(calls(requests), ['GET /api/v1/products/gift-aid/versions/2.2.2', 'POST /api/v1/zips/upload'])
    })

    it('does not say Herald holds nothing when the upload got no answer', async (t) => {
      const { core } = await coreWithOutputs(t)
      const recorded = heraldFetch([FRESH[1]])
      const fetch = (url, options = {}) => {
        if (url === API.upload) {
          throw new TypeError('fetch failed', { cause: new Error('socket hang up') })
        }

        return recorded.fetch(url, options)
      }

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        (error) => {
          assert.match(error.message, /Uploading give-gift-aid\.zip to Herald failed \(no answer: socket hang up\)/)
          assert.match(error.message, /may have stored the ZIP anyway\. No version was changed/)
          assert.doesNotMatch(error.message, /Nothing was published/)

          return true
        }
      )
    })

    it('does not say Herald holds nothing when the upload answer names no ZIP', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([FRESH[1], { method: 'POST', path: API.upload, status: 201, body: {} }])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        (error) => {
          assert.match(error.message, /Uploading give-gift-aid\.zip to Herald failed \(HTTP 201: \{\}\)/)
          assert.match(error.message, /may have stored the ZIP anyway/)
          assert.doesNotMatch(error.message, /Nothing was published/)

          return true
        }
      )
    })

    it('names the network failure when Herald does not answer', async (t) => {
      const { core } = await coreWithOutputs(t)
      const fetch = async () => {
        throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND herald.test') })
      }

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /failed \(no answer: getaddrinfo ENOTFOUND herald\.test\)/
      )
    })

    it('uploads nothing when the read of the version fails', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([FRESH[0], { method: 'GET', path: API.version, status: 500, body: { error: 'database error' } }])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Reading gift-aid 2\.2\.2 in Herald failed \(HTTP 500: database error\)\. Nothing was published to Herald/
      )
      assert.strictEqual(requests.length, 1)
    })

    it('shows the whole answer when its error is not text', async (t) => {
      const { core } = await coreWithOutputs(t)
      // The shape a gateway in front of Herald answers with; Herald's own `error` is always text.
      const { fetch } = heraldFetch([{ method: 'GET', path: API.version, status: 502, body: { error: { code: 502, message: 'Bad Gateway' } } }])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Reading gift-aid 2\.2\.2 in Herald failed \(HTTP 502: \{"error":\{"code":502,"message":"Bad Gateway"\}\}\)/
      )
    })

    it('does not say the version is missing when the create got no answer', async (t) => {
      const { core } = await coreWithOutputs(t)
      const recorded = heraldFetch(FRESH.slice(0, 2))
      const fetch = (url, options = {}) => {
        if (options.method === 'POST' && url === API.versions) {
          throw new TypeError('fetch failed', { cause: new Error('socket hang up') })
        }

        return recorded.fetch(url, options)
      }

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        (error) => {
          assert.match(error.message, /Creating gift-aid 2\.2\.2 in Herald failed \(no answer: socket hang up\)/)
          assert.match(error.message, /may have created the version anyway: run it again/)
          assert.doesNotMatch(error.message, /no version of gift-aid was changed/)

          return true
        }
      )
    })

    it('treats an answer whose body cannot be read as no answer', async (t) => {
      const { core } = await coreWithOutputs(t)
      const fetch = async () => ({
        status: 201,
        text: async () => {
          throw new TypeError('terminated')
        },
      })

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Reading gift-aid 2\.2\.2 in Herald failed \(no answer: terminated\)\. Nothing was published to Herald/
      )
    })

    it('says where the ZIP is when the create finds no product', async (t) => {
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

    it('gives the reason Herald refused the create with when it is not that the version exists', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch, requests } = heraldFetch([
        FRESH[0],
        FRESH[1],
        { method: 'POST', path: API.versions, status: 400, body: { error: 'zip not found' } },
        FRESH[3],
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Creating gift-aid 2\.2\.2 in Herald failed \(HTTP 400: zip not found\)\. The ZIP is in Herald as 11111111/
      )
      // Not taken for a version another run created: the version is not read again, nor updated.
      assert.deepStrictEqual(calls(requests), [
        'GET /api/v1/products/gift-aid/versions/2.2.2',
        'POST /api/v1/zips/upload',
        'POST /api/v1/products/gift-aid/versions',
      ])
    })

    it('does not say what the version holds when the update gets a server error', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        ...FRESH.slice(0, 3),
        { method: 'PATCH', path: API.version, status: 500, body: { error: 'database error' } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        (error) => {
          assert.match(error.message, /Updating gift-aid 2\.2\.2 in Herald failed \(HTTP 500: database error\)/)
          assert.match(error.message, /did not confirm the update/)
          assert.doesNotMatch(error.message, /it is not published|is as it was/)

          return true
        }
      )
      assert.deepStrictEqual(outputs(), {})
    })

    it('says a new version stayed a draft when Herald refuses the update', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        ...FRESH.slice(0, 3),
        { method: 'PATCH', path: API.version, status: 400, body: { error: 'changelog too long' } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /failed \(HTTP 400: changelog too long\)\. The version was created as a draft with the ZIP 11111111.* and is still that draft/
      )
    })

    it('does not say a new draft is not a draft when Herald refuses the update', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        ...FRESH.slice(0, 3),
        { method: 'PATCH', path: API.version, status: 400, body: { error: 'changelog too long' } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv({ INPUT_STATUS: 'draft' }), fetch, cwd: checkoutWith(), now: NOW }),
        (error) => {
          assert.match(error.message, /The version was created as a draft with the ZIP 11111111.* and is still that draft: the update was not applied\.$/)
          assert.doesNotMatch(error.message, /is not draft/)

          return true
        }
      )
    })

    it('fails when Herald answers the update with another status', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        ...FRESH.slice(0, 3),
        { method: 'PATCH', path: API.version, body: { version: '2.2.2', status: 'draft', zip_id: ZIP_ID } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Herald answered the update of gift-aid 2\.2\.2 with status 'draft'.*not 'published'/
      )
      assert.deepStrictEqual(outputs(), {})
    })

    it('fails when Herald answers the update with another ZIP', async (t) => {
      const { core, outputs } = await coreWithOutputs(t)
      const other = '99999999-2222-4333-8444-555555555555'
      const { fetch } = heraldFetch([
        ...FRESH.slice(0, 3),
        { method: 'PATCH', path: API.version, body: { version: '2.2.2', status: 'published', zip_id: other } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /Herald answered the update of gift-aid 2\.2\.2 with status 'published' and the ZIP 99999999.*not 'published' and 11111111/
      )
      assert.deepStrictEqual(outputs(), {})
    })

    it('says an existing version is as it was when the update is refused', async (t) => {
      const { core } = await coreWithOutputs(t)
      const { fetch } = heraldFetch([
        FRESH[0],
        { method: 'GET', path: API.version, body: { ...CREATED, status: 'published', zip_id: 'older-zip', changelog: '* Fix - One thing.' } },
        { method: 'PATCH', path: API.version, status: 403, body: { error: 'forbidden' } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        /failed \(HTTP 403: forbidden\)\. The version is as it was.*ZIP 11111111.*with no version pointing at it/
      )
    })

    it('does not say no version points at a ZIP Herald already held when the update is refused', async (t) => {
      const { core } = await coreWithOutputs(t)
      // The version already points at these bytes: a rerun whose build came out identical.
      const { fetch } = heraldFetch([
        { method: 'POST', path: API.upload, status: 400, body: { error: `a ZIP with this content already exists (id: ${ZIP_ID})` } },
        { method: 'GET', path: API.version, body: { ...CREATED, status: 'published', changelog: '* Fix - One thing.' } },
        { method: 'PATCH', path: API.version, status: 403, body: { error: 'forbidden' } },
      ])

      await assert.rejects(
        runHeraldPublish({ core, env: publishEnv(), fetch, cwd: checkoutWith(), now: NOW }),
        (error) => {
          assert.match(error.message, /failed \(HTTP 403: forbidden\)\. The version is as it was.*ZIP 11111111/)
          assert.doesNotMatch(error.message, /no version pointing at it/)

          return true
        }
      )
    })
  })
})
