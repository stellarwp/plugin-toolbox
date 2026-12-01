'use strict'

/**
 * Publishes a plugin ZIP to Herald, the service customers download paid plugins from. It uploads
 * the ZIP and creates the version when the product does not have it yet. It then points the version
 * at the ZIP and sets its status.
 *
 * It is what a person does by hand in the Herald dashboard for a paid release: New Version, Upload
 * new, check the changelog and the release date, Create, then Publish. A deploy workflow runs it
 * after the build and before release-publish, so a failed upload leaves no GitHub release behind.
 *
 * Herald fills the changelog and the release date of a new version from the entry of that version
 * in the ZIP's changelog.txt or readme.txt. The action keeps both, takes the version header out of
 * the changelog, and gives today's date to a version Herald found none for.
 *
 * Running it again for the same version is safe: the version is updated, never created twice, and a
 * ZIP Herald already holds is reused.
 *
 * Herald is not the GitHub API, so the calls go through `fetch`, with a `ci` API key that can only
 * upload ZIPs and create, read and update versions.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const { markdownLink } = require('../../lib/github.js')
const { lines: nonEmptyLines } = require('../../lib/inputs.js')
const { validateVersion: validateReleaseVersion } = require('../../lib/versions.js')

/** Closes every error message raised with nothing of this run written to Herald. */
const NOTHING = 'Nothing was published to Herald.'

/** The states a Herald version can be in. Only a published version is served to customers. */
const STATUSES = ['draft', 'review', 'published']

/** How long the upload may take, and every other request. A hung request must not hold the deploy. */
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 30 * 1000

/**
 * What Herald answers, with a 400, to a ZIP whose bytes it already holds. The id in the message is
 * the only way a `ci` key learns which record that is, since it cannot list ZIPs.
 */
const DUPLICATE_ZIP = /a ZIP with this content already exists \(id: ([0-9a-f-]{36})\)/i

/** The signatures of the zip records the reader below walks. */
const ZIP_END_OF_DIRECTORY = 0x06054b50
const ZIP_DIRECTORY_ENTRY = 0x02014b50
const ZIP_LOCAL_HEADER = 0x04034b50

/** How much of a file WordPress reads to find its header, and the most a main file may inflate to. */
const HEADER_BYTES = 8192
const MAIN_FILE_LIMIT = 5 * 1024 * 1024

/**
 * Reads the version to publish: the shared rule, with this action's closing line.
 *
 * @param {string} version The `version` input.
 *
 * @throws {Error} When it is empty or not three or four numeric parts.
 *
 * @returns {string} The version, without surrounding whitespace.
 */
function validateVersion(version) {
  return validateReleaseVersion(version, NOTHING)
}

/**
 * Reads the `herald-url` input: where Herald answers, with no path of its own to add. There is no
 * default: the caller names the instance, so a run never reaches one nobody chose.
 *
 * @param {string} url The input value.
 *
 * @throws {Error} When it is empty, not a URL, carries credentials, a query or a fragment, or is not
 *                 HTTPS. Plain HTTP is accepted for a Herald on the same machine, for local tests.
 *
 * @returns {string} The URL without a trailing slash.
 */
function readUrl(url) {
  const trimmed = String(url ?? '').trim()

  if (trimmed === '') {
    throw new Error(`No herald-url was given: pass the address of the Herald instance to publish to. ${NOTHING}`)
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`herald-url '${trimmed}' is not a URL. ${NOTHING}`)
  }

  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    throw new Error(`herald-url '${trimmed}' is not HTTPS, so the API key would be sent unencrypted. ${NOTHING}`)
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`herald-url has to be an address only, with no credentials, query or fragment. ${NOTHING}`)
  }

  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
}

/**
 * Reads the `product-slug` input: the slug of the product in Herald, as its Products page shows it.
 *
 * @param {string} slug The input value.
 *
 * @throws {Error} When it is empty, holds whitespace or a URL delimiter, or is `.` or `..`.
 *
 * @returns {string} The slug, without surrounding whitespace.
 */
function readProductSlug(slug) {
  const trimmed = String(slug ?? '').trim()

  if (trimmed === '') {
    throw new Error(`No product-slug was given: pass the slug of the product in Herald. ${NOTHING}`)
  }

  if (/[\s/\\?#]/.test(trimmed)) {
    throw new Error(`product-slug '${trimmed}' is not a Herald slug: it holds a space or one of / \\ ? #. ${NOTHING}`)
  }

  // A URL reads these two as the folder itself and the one above it, so the request would go to
  // another path than the product's.
  if (trimmed === '.' || trimmed === '..') {
    throw new Error(`product-slug '${trimmed}' is not a Herald slug: . and .. change the path of the request. ${NOTHING}`)
  }

  return trimmed
}

/**
 * Reads the `status` input: the state the version is left in.
 *
 * @param {string} status The input value.
 *
 * @throws {Error} When it is not one of Herald's three states.
 *
 * @returns {string} The status, `published` when the input is empty.
 */
function readStatus(status) {
  const trimmed = String(status ?? '')
    .trim()
    .toLowerCase()

  if (trimmed === '') {
    return 'published'
  }

  if (!STATUSES.includes(trimmed)) {
    throw new Error(`status '${String(status).trim()}' is not one of ${STATUSES.join(', ')}. ${NOTHING}`)
  }

  return trimmed
}

/**
 * Reads the `zip` input: the build to upload.
 *
 * @param {string} zip The input value, a path relative to the checkout.
 * @param {string} cwd The checkout.
 *
 * @throws {Error} When it is empty, not a `.zip`, not a file, or an empty file.
 *
 * @returns {{name: string, data: Buffer}} The file's name and its bytes.
 */
function readZip(zip, cwd) {
  const trimmed = String(zip ?? '').trim()

  if (trimmed === '') {
    throw new Error(`No zip was given: pass the path of the build to upload. ${NOTHING}`)
  }

  if (!trimmed.toLowerCase().endsWith('.zip')) {
    throw new Error(`zip '${trimmed}' is not a .zip file. ${NOTHING}`)
  }

  const file = path.resolve(cwd, trimmed)
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    stat = null
  }

  if (!stat?.isFile()) {
    throw new Error(`zip '${trimmed}' is not a file in the checkout. ${NOTHING}`)
  }

  if (stat.size === 0) {
    throw new Error(`zip '${trimmed}' is empty. ${NOTHING}`)
  }

  return { name: path.basename(file), data: fs.readFileSync(file) }
}

/**
 * Reads the `changelog-file` input: the entries of this version, one per line.
 *
 * Herald's changelog field takes entries only, and its own check reports a version header there as
 * an error. The action takes the entries in the form Herald writes them, each starting with `* `,
 * and refuses a file with any other line.
 *
 * @param {string} input The input value, a path relative to the checkout.
 * @param {string} cwd   The checkout.
 *
 * @throws {Error} When the file is missing, has no entry, or has a line that is not an entry.
 *
 * @returns {string|null} The entries, or null when the input is empty and the changelog is left alone.
 */
function readChangelogFile(input, cwd) {
  const trimmed = String(input ?? '').trim()

  if (trimmed === '') {
    return null
  }

  let text
  try {
    text = fs.readFileSync(path.resolve(cwd, trimmed), 'utf8')
  } catch {
    throw new Error(`changelog-file '${trimmed}' is not a file in the checkout. ${NOTHING}`)
  }

  const entries = nonEmptyLines(text)

  if (entries.length === 0) {
    throw new Error(
      `changelog-file '${trimmed}' has no entry. Leave the input out to keep the changelog Herald has. ${NOTHING}`
    )
  }

  const stray = entries.find((line) => !line.startsWith('* '))
  if (stray !== undefined) {
    throw new Error(
      `changelog-file '${trimmed}' has a line that is not an entry: '${stray}'. Herald takes entries only, ` +
        `each starting with '* ', with no version and no date. ${NOTHING}`
    )
  }

  return entries.join('\n')
}

/**
 * Lists the files of a zip from its central directory, the index at the end of the archive.
 *
 * @param {Buffer} zip The archive.
 *
 * @returns {Array<{name: string, method: number, size: number, offset: number}>|null} Each file's
 *          name, compression method, compressed size and the offset of its local header. Null when
 *          the bytes are not a zip this reader walks: no directory, or a zip64 archive.
 */
function zipEntries(zip) {
  // The end record is the last 22 bytes, or sits before a comment of at most 65535.
  let end = -1
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === ZIP_END_OF_DIRECTORY) {
      end = at
      break
    }
  }

  if (end === -1) {
    return null
  }

  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  if (count === 0xffff || at === 0xffffffff) {
    return null
  }

  const entries = []
  for (let index = 0; index < count; index++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== ZIP_DIRECTORY_ENTRY) {
      return null
    }

    const nameLength = zip.readUInt16LE(at + 28)
    entries.push({
      name: zip.toString('utf8', at + 46, at + 46 + nameLength),
      method: zip.readUInt16LE(at + 10),
      size: zip.readUInt32LE(at + 20),
      offset: zip.readUInt32LE(at + 42),
    })
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }

  return entries
}

/**
 * Reads the first bytes of one file of a zip.
 *
 * @param {Buffer} zip   The archive.
 * @param {object} entry One of `zipEntries`.
 *
 * @returns {string|null} The start of the file as text, or null when it cannot be read: a method
 *                        other than stored or deflated, or data that does not inflate.
 */
function zipFileStart(zip, entry) {
  const at = entry.offset
  if (at + 30 > zip.length || zip.readUInt32LE(at) !== ZIP_LOCAL_HEADER) {
    return null
  }

  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28)
  const data = zip.subarray(start, start + entry.size)

  // Stored (0) and deflated (8) are the two methods this reads.
  if (entry.method !== 0 && entry.method !== 8) {
    return null
  }

  try {
    const file = entry.method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: MAIN_FILE_LIMIT })

    return file.subarray(0, HEADER_BYTES).toString('utf8')
  } catch {
    return null
  }
}

/**
 * Cleans the value of a header line the way WordPress does: the end of a comment or a closing PHP
 * tag on the same line is not part of it, so `2.2.2 ?>` reads as `2.2.2`.
 *
 * @param {string} value What follows the header's name on its line.
 *
 * @returns {string} The value, without that closing and without surrounding whitespace.
 */
function headerValue(value) {
  return value.replace(/\s*(?:\*\/|\?>).*/, '').trim()
}

/**
 * Reads the version in the header of the plugin or the theme inside a zip, as WordPress finds it:
 * a `.php` right inside the top folder with a `Plugin Name` header, or the `style.css` there with
 * a `Theme Name` header.
 *
 * The action compares it with the version being released before anything is sent. For a ZIP
 * Herald already holds it is the only version there is to compare: Herald answers that upload
 * with the id of its record and nothing about what is in it.
 *
 * @param {Buffer} zip The archive.
 *
 * @returns {{file: string, version: string}|null} The main file and its version, or null when the
 *          bytes are not a zip this reads, or no main file with a version is found.
 */
function readZipVersion(zip) {
  const entries = zipEntries(zip)
  if (entries === null) {
    return null
  }

  for (const entry of entries) {
    const plugin = /^[^/]+\/[^/]+\.php$/.test(entry.name)
    const theme = /^[^/]+\/style\.css$/.test(entry.name)
    if (!plugin && !theme) {
      continue
    }

    const start = zipFileStart(zip, entry)
    const named = plugin ? /^[ \t/*#@]*Plugin Name:/im : /^[ \t/*#@]*Theme Name:/im
    if (start === null || !named.test(start)) {
      continue
    }

    const version = /^[ \t/*#@]*Version:(.*)$/im.exec(start)
    const value = version ? headerValue(version[1]) : ''

    return value === '' ? null : { file: entry.name, version: value }
  }

  return null
}

/**
 * Takes the version headers out of a changelog Herald filled from the ZIP.
 *
 * Herald writes the entry it found as `= 4.17.0 | 2026-11-25 =` followed by the entries. The
 * changelog field takes entries only, so the header line goes and the entries stay as they are.
 * A header is a line that starts and ends with `=`, the lines Herald's own changelog check does
 * not count as entries.
 *
 * @param {*} changelog The changelog of the version, as Herald answered it.
 *
 * @returns {string|null} The changelog without header lines, empty when it held nothing else. Null
 *                        when there is nothing to change: no changelog, or no header in it.
 */
function entriesOnly(changelog) {
  if (typeof changelog !== 'string' || changelog.trim() === '') {
    return null
  }

  const lines = changelog.split(/\r?\n/)
  const kept = lines.filter((line) => !/^=.*=$/.test(line.trim()))

  return kept.length === lines.length ? null : kept.join('\n').trim()
}

/**
 * Reads the `api-key` input.
 *
 * @param {string} key The input value.
 *
 * @throws {Error} When it is empty or holds whitespace, which a pasted secret sometimes does.
 *
 * @returns {string} The key.
 */
function readApiKey(key) {
  const trimmed = String(key ?? '').trim()

  if (trimmed === '') {
    throw new Error(`No api-key was given: pass the Herald key of scope ci, from a secret. ${NOTHING}`)
  }

  if (/\s/.test(trimmed)) {
    throw new Error(`api-key holds whitespace, so it is not the key Herald issued. ${NOTHING}`)
  }

  return trimmed
}

/**
 * Sends one request to Herald and reads the answer, without throwing. A request that got no answer,
 * or whose answer could not be read, comes back with status 0, so each caller can say what was
 * already written when it failed.
 *
 * A redirect is refused rather than followed. It would send the key to another address, and a
 * redirected POST loses its body.
 *
 * @param {object}   options
 * @param {Function} options.fetch   The fetch to use.
 * @param {string}   options.url     The full address.
 * @param {string}   options.method  The HTTP method.
 * @param {string}   options.apiKey  The Herald key.
 * @param {object}   options.json    A value to send as the JSON body.
 * @param {FormData} options.form    A form to send instead.
 * @param {number}   options.timeout Milliseconds before the request is given up.
 *
 * @returns {Promise<{status: number, data: object|null, reason: string}>} The status, the JSON body
 *          when there is one, and Herald's error message or the network's.
 */
async function send({ fetch, url, method = 'GET', apiKey, json, form, timeout = REQUEST_TIMEOUT_MS }) {
  const headers = { authorization: `Bearer ${apiKey}`, accept: 'application/json' }
  let body

  if (json !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(json)
  } else if (form !== undefined) {
    body = form
  }

  let response
  try {
    response = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(timeout) })
  } catch (error) {
    return { status: 0, data: null, reason: error.cause?.message ?? error.message }
  }

  let text
  try {
    text = await response.text()
  } catch (error) {
    return { status: 0, data: null, reason: error.cause?.message ?? error.message }
  }

  let data = null
  try {
    data = text === '' ? null : JSON.parse(text)
  } catch {
    data = null
  }

  // Herald's `error` is text. An answer from something in front of it may carry an object there,
  // and then the body as it came says more than `[object Object]`.
  const reason = typeof data?.error === 'string' ? data.error : text

  return { status: response.status, data, reason: reason.slice(0, 300) }
}

/**
 * Says how a request failed, for an error message.
 *
 * @param {{status: number, reason: string}} answer What `send` returned.
 *
 * @returns {string} `HTTP 401: unauthorized`, or `no answer: fetch failed`.
 */
function failure(answer) {
  return answer.status === 0 ? `no answer: ${answer.reason}` : `HTTP ${answer.status}: ${answer.reason}`
}

/**
 * Whether a failed write may have been applied anyway. Only a refusal (4xx) says that Herald
 * wrote nothing. No answer, a server error, or an answer of a shape the action does not expect
 * leaves it unknown.
 *
 * @param {{status: number}} answer What `send` returned.
 *
 * @returns {boolean} True when what Herald holds is not known.
 */
function unconfirmed(answer) {
  return answer.status < 400 || answer.status >= 500
}

/**
 * Uploads the ZIP, or finds the record of a ZIP Herald already holds.
 *
 * Herald refuses bytes it has already stored and names the record in the refusal. A retry whose
 * build came out identical takes that id, so it can go on and update the version.
 *
 * @param {object}   options
 * @param {Function} options.fetch  The fetch to use.
 * @param {string}   options.base   Herald's address.
 * @param {string}   options.apiKey The Herald key.
 * @param {object}   options.zip    What `readZip` returned.
 *
 * @throws {Error} When the upload fails for any reason but a duplicate. A refused upload stored
 *                 nothing; any other failure may have left the ZIP in Herald, and the error says so.
 *
 * @returns {Promise<{id: string, sha256: string, meta: object|null, reused: boolean}>} The ZIP
 *          record. For a reused record, `sha256` is the hash of the file and `meta` is null.
 */
async function uploadZip({ fetch, base, apiKey, zip }) {
  const form = new FormData()
  form.append('file', new Blob([zip.data], { type: 'application/zip' }), zip.name)

  const answer = await send({
    fetch,
    url: `${base}/api/v1/zips/upload`,
    method: 'POST',
    apiKey,
    form,
    timeout: UPLOAD_TIMEOUT_MS,
  })

  if (answer.status === 201 && typeof answer.data?.id === 'string') {
    return { id: answer.data.id, sha256: String(answer.data.sha256 ?? ''), meta: answer.data.meta ?? null, reused: false }
  }

  const duplicate = answer.status === 400 ? DUPLICATE_ZIP.exec(answer.reason) : null
  if (duplicate) {
    // The refusal names the record and gives no hash. Herald found the record by the SHA-256 of
    // the bytes it was sent, so the hash of the file is the hash of the record. They differ only
    // for a ZIP with macOS files (`__MACOSX/`, `.DS_Store`), which Herald removes before hashing.
    const sha256 = crypto.createHash('sha256').update(zip.data).digest('hex')

    return { id: duplicate[1], sha256, meta: null, reused: true }
  }

  const left = unconfirmed(answer) ? 'Herald may have stored the ZIP anyway. No version was changed.' : NOTHING

  throw new Error(`Uploading ${zip.name} to Herald failed (${failure(answer)}). ${left}`)
}

/**
 * Closes the error of a run that left the ZIP in Herald and changed no version.
 *
 * @param {string} id      The id of the ZIP record.
 * @param {string} product The product's slug.
 *
 * @returns {string} The sentence.
 */
function stored(id, product) {
  return `The ZIP is in Herald as ${id}, and no version of ${product} was changed.`
}

/**
 * Creates the version, pointing at the ZIP. Herald creates it as a draft.
 *
 * Two runs for one version can both find it missing. The create of the second is refused, and
 * that run reads the version the first one created.
 *
 * @param {object}   options
 * @param {object}   options.core       The @actions/core toolkit, for the warning.
 * @param {Function} options.fetch      The fetch to use.
 * @param {string}   options.apiKey     The Herald key.
 * @param {string}   options.versions   The address of the product's versions.
 * @param {string}   options.versionUrl The address of this version.
 * @param {string}   options.product    The product's slug.
 * @param {string}   options.version    The version.
 * @param {object}   options.uploaded   What `uploadZip` returned.
 *
 * @throws {Error} When Herald does not create the version, for any reason but that it exists.
 *
 * @returns {Promise<{current: object|null, created: boolean}>} What Herald holds for the version,
 *          and whether this run created it. `current` is null when another run created the version
 *          and reading it failed.
 */
async function createVersion({ core, fetch, apiKey, versions, versionUrl, product, version, uploaded }) {
  // Only the version and the ZIP: Herald fills the changelog and the release date from the entry
  // of this version in the ZIP's changelog.txt or readme.txt, and a date sent here would replace
  // that one.
  const answer = await send({ fetch, url: versions, method: 'POST', apiKey, json: { version, zip_id: uploaded.id } })

  if (answer.status === 201) {
    return { current: answer.data, created: true }
  }

  // Two runs for one version: the other created it between the read and this call.
  const raced = answer.status === 400 && /already exists/i.test(answer.reason)
  if (!raced) {
    const left = unconfirmed(answer)
      ? `Herald may have created the version anyway: run it again, and a version found there is updated. The ZIP is in Herald as ${uploaded.id}.`
      : stored(uploaded.id, product)
    throw new Error(`Creating ${product} ${version} in Herald failed (${failure(answer)}). ${left}`)
  }

  // The other run may stop before its own update, so this one reads what was created and makes
  // the same corrections to the changelog and the release date. The update decides the outcome
  // either way, so a read that fails here does not stop the run: it warns that the corrections
  // were not made.
  const again = await send({ fetch, url: versionUrl, apiKey })
  if (again.status === 200) {
    return { current: again.data, created: false }
  }

  core.warning(
    `Another run created ${product} ${version}, and reading it failed (${failure(again)}). ` +
      'Its changelog header and release date were not corrected: check them in Herald.'
  )

  return { current: null, created: false }
}

/**
 * The changelog and the release date to send with the update, when either needs a change.
 *
 * The changelog field takes entries only. Without a file, the header Herald wrote above the
 * entries it read from the ZIP goes; a changelog with no header is left alone. A version with no
 * release date gets today's, in UTC.
 *
 * @param {object}      options
 * @param {object}      options.core      The @actions/core toolkit, for the log.
 * @param {string|null} options.changelog What `readChangelogFile` returned.
 * @param {object|null} options.current   What Herald holds for the version, or null when unknown.
 * @param {Date}        options.now       The current time.
 *
 * @returns {{changelog?: string, release_date?: string}} The fields to change. Empty when neither
 *          needs a change.
 */
function corrections({ core, changelog, current, now }) {
  const entries = changelog ?? entriesOnly(current?.changelog)
  if (changelog === null && entries !== null) {
    core.info('Took the version header out of the changelog Herald read from the ZIP.')
  }
  const undated = current !== null && !current?.release_date

  return {
    ...(entries === null ? {} : { changelog: entries }),
    ...(undated ? { release_date: `${now.toISOString().slice(0, 10)}T00:00:00Z` } : {}),
  }
}

/**
 * Updates the version in one call and checks what Herald answers.
 *
 * One call for the ZIP, the status and the rest: Herald writes them together, so a refused update
 * never leaves the version published with the old ZIP.
 *
 * @param {object}   options
 * @param {Function} options.fetch      The fetch to use.
 * @param {string}   options.apiKey     The Herald key.
 * @param {string}   options.versionUrl The address of this version.
 * @param {string}   options.product    The product's slug.
 * @param {string}   options.version    The version.
 * @param {object}   options.fields     What to send: the ZIP, the status and the corrections.
 * @param {object}   options.uploaded   What `uploadZip` returned.
 * @param {boolean}  options.created    Whether this run created the version.
 *
 * @throws {Error} When Herald does not apply the update, or its answer shows another status or
 *                 another ZIP. The message says what Herald holds.
 *
 * @returns {Promise<void>} Resolves once Herald's answer shows the status and the ZIP sent.
 */
async function updateVersion({ fetch, apiKey, versionUrl, product, version, fields, uploaded, created }) {
  const { status } = fields
  const answer = await send({ fetch, url: versionUrl, method: 'PATCH', apiKey, json: fields })

  if (answer.status !== 200) {
    // A ZIP Herald already held may have a version pointing at it, this one included.
    let left = `The version is as it was. The ZIP ${uploaded.id} is in Herald${uploaded.reused ? '' : ', with no version pointing at it'}.`
    if (unconfirmed(answer)) {
      left = `Herald did not confirm the update, so the version may or may not be ${status} with the ZIP ${uploaded.id}. Run it again: the version is updated, not created twice.`
    } else if (created) {
      left = `The version was created as a draft with the ZIP ${uploaded.id} and is still that draft: the update was not applied.`
    }

    throw new Error(`Updating ${product} ${version} in Herald failed (${failure(answer)}). ${left}`)
  }

  // A 200 is not the proof: the answer has to show the status and the ZIP that were asked for.
  if (answer.data?.status !== status || answer.data?.zip_id !== uploaded.id) {
    throw new Error(
      `Herald answered the update of ${product} ${version} with status '${answer.data?.status}' and the ZIP ` +
        `${answer.data?.zip_id}, not '${status}' and ${uploaded.id}. Check the version in Herald before running it again.`
    )
  }
}

/**
 * Publishes the ZIP as a version of the product.
 *
 * @param {object}   options
 * @param {object}   options.core  The @actions/core toolkit, for the log, the outputs and the summary.
 * @param {object}   options.env   The environment the action manifest put its inputs in.
 * @param {Function} options.fetch The fetch to use, the runtime's by default.
 * @param {string}   options.cwd   The checkout, the working directory by default.
 * @param {Date}     options.now   The current time, for the release date of a version with none.
 *
 * @throws {Error} When an input is wrong, the ZIP holds another version, Herald does not have the
 *                 product or refuses a call, or its answer to the update shows another status or
 *                 another ZIP.
 *
 * @returns {Promise<void>} Resolves once Herald confirms the version points at the ZIP, in the
 *                          status asked for.
 */
async function runHeraldPublish({ core, env, fetch = globalThis.fetch, cwd = process.cwd(), now = new Date() }) {
  const version = validateVersion(env.INPUT_VERSION)
  const base = readUrl(env.INPUT_HERALD_URL)
  const product = readProductSlug(env.INPUT_PRODUCT_SLUG)
  const status = readStatus(env.INPUT_STATUS)
  const zip = readZip(env.INPUT_ZIP, cwd)
  const changelog = readChangelogFile(env.INPUT_CHANGELOG_FILE, cwd)
  const apiKey = readApiKey(env.INPUT_API_KEY)
  core.setSecret(apiKey)

  core.info(`Publishing ${product} ${version} to ${base}.`)

  // The version in the ZIP's own plugin header, read here so a ZIP of another version, or of
  // another plugin on another version, stops before anything is sent.
  const inside = readZipVersion(zip.data)
  if (inside !== null && inside.version !== version) {
    throw new Error(`${zip.name} is version ${inside.version} (${inside.file}), not ${version}. ${NOTHING}`)
  }

  const versions = `${base}/api/v1/products/${encodeURIComponent(product)}/versions`
  const versionUrl = `${versions}/${encodeURIComponent(version)}`

  // Read before the upload: a key Herald refuses and a product it does not have stop here, with
  // no ZIP left behind. Herald answers 404 for both a missing product and a missing version.
  const found = await send({ fetch, url: versionUrl, apiKey })
  if (found.status === 404 && /product\b.*not found/i.test(found.reason)) {
    throw new Error(`Herald has no product '${product}': create it there, or correct the slug. ${NOTHING}`)
  }

  if (found.status !== 200 && found.status !== 404) {
    throw new Error(`Reading ${product} ${version} in Herald failed (${failure(found)}). ${NOTHING}`)
  }

  const uploaded = await uploadZip({ fetch, base, apiKey, zip })
  core.info(
    uploaded.reused
      ? `Herald already holds ${zip.name} as ${uploaded.id} (sha256 ${uploaded.sha256}): reusing it.`
      : `Uploaded ${zip.name} as ${uploaded.id} (sha256 ${uploaded.sha256}).`
  )

  // Herald reads the plugin header too, of a ZIP it stores for the first time. It is the check
  // left when the read above found no version. Herald gives the rest of the header line as it
  // is, so the value is cleaned the same way as the action's own read.
  const zipVersion = typeof uploaded.meta?.version === 'string' ? headerValue(uploaded.meta.version) : ''
  if (zipVersion !== '' && zipVersion !== version) {
    throw new Error(
      `${zip.name} is version ${zipVersion} (${uploaded.meta.main_file ?? 'main file unknown'}), ` +
        `not ${version}, so it was not published. ${stored(uploaded.id, product)}`
    )
  }

  if (inside === null && zipVersion === '') {
    core.warning(`The version inside ${zip.name} could not be read, so it was not compared with ${version}.`)
  }

  // What Herald holds for the version, and whether this run created it. `current` is null only
  // when another run created the version and reading it failed.
  const { current, created } =
    found.status === 200
      ? { current: found.data, created: false }
      : await createVersion({ core, fetch, apiKey, versions, versionUrl, product, version, uploaded })

  const fields = { zip_id: uploaded.id, status, ...corrections({ core, changelog, current, now }) }
  await updateVersion({ fetch, apiKey, versionUrl, product, version, fields, uploaded, created })

  // Herald has no page per version. The product's versions page lists them newest first.
  const versionsUrl = `${base}/admin/products/${encodeURIComponent(product)}/versions`

  core.info(`${product} ${version} is ${status} in Herald with the ZIP ${uploaded.id}: ${versionsUrl}`)
  core.setOutput('zip-id', uploaded.id)
  core.setOutput('sha256', uploaded.sha256)
  core.setOutput('status', status)
  core.setOutput('created', created ? 'true' : 'false')
  core.setOutput('versions-url', versionsUrl)
  // One item of the list the deploy's actions write to the job summary.
  const lines = [
    `- **Herald:** ${markdownLink(`${product} ${version}`, versionsUrl)} is ${status}, version ${created ? 'created' : 'updated'}.`,
    `  - ZIP: ${uploaded.id}`,
    ...(uploaded.sha256 === '' ? [] : [`  - SHA-256: ${uploaded.sha256}`]),
  ]
  await core.summary.addRaw(lines.join('\n'), true).write()
}

module.exports = {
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
}
