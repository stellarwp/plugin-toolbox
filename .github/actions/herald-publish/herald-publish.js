'use strict'

/**
 * Publishes a plugin ZIP to Herald, the service customers download paid plugins from: uploads the
 * ZIP, creates the version when the product does not have it yet, then points the version at the
 * ZIP and sets its status, release date and changelog.
 *
 * It is what a person does by hand in the Herald dashboard for a paid release: New Version, Upload
 * new, the release date and the changelog, Create, then Publish. A deploy workflow runs it after the
 * build and before release-publish, so a failed upload leaves no GitHub release behind.
 *
 * Running it again for the same version is safe: the version is updated, never created twice, and a
 * ZIP Herald already holds is reused.
 *
 * Herald is not the GitHub API, so the calls go through `fetch`, with a `ci` API key that can only
 * upload ZIPs and create, read and update versions.
 */

const fs = require('node:fs')
const path = require('node:path')

const { validateVersion: validateReleaseVersion } = require('../../lib/versions.js')

/** Closes every error message raised before the first write. */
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
 * Reads the `herald-url` input: where Herald answers, with no path of its own to add.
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
    throw new Error(`No herald-url was given: pass the address of the Herald instance. ${NOTHING}`)
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`herald-url '${trimmed}' is not a URL. ${NOTHING}`)
  }

  const local = ['localhost', '127.0.0.1'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    throw new Error(`herald-url '${trimmed}' is not HTTPS, and the API key would travel in the clear. ${NOTHING}`)
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`herald-url has to be an address only, with no credentials, query or fragment. ${NOTHING}`)
  }

  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
}

/**
 * Reads the `product` input: the slug of the product in Herald, as its Products page shows it.
 *
 * @param {string} product The input value.
 *
 * @throws {Error} When it is empty or holds whitespace or a URL delimiter.
 *
 * @returns {string} The slug, without surrounding whitespace.
 */
function readProduct(product) {
  const trimmed = String(product ?? '').trim()

  if (trimmed === '') {
    throw new Error(`No product was given: pass the slug of the product in Herald. ${NOTHING}`)
  }

  if (/[\s/\\?#]/.test(trimmed)) {
    throw new Error(`product '${trimmed}' is not a Herald slug: it holds a space or one of / \\ ? #. ${NOTHING}`)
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
 * @returns {{name: string, file: string, size: number}} The file's name, its path and its size.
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

  return { name: path.basename(file), file, size: stat.size }
}

/**
 * Reads the `changelog-file` input: the entries of this version, one per line.
 *
 * Herald's changelog field takes entries only, each starting with `* `. A version header, a date or
 * a blank title breaks the page the changelog is shown on, so anything else is refused.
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

  const entries = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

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
 * Reads the `release-date` input.
 *
 * @param {string} date The input value, as `YYYY-MM-DD`.
 *
 * @throws {Error} When it is not a calendar date in that form.
 *
 * @returns {string|null} The date as Herald takes it, or null when the input is empty.
 */
function readReleaseDate(date) {
  const trimmed = String(date ?? '').trim()

  if (trimmed === '') {
    return null
  }

  const iso = `${trimmed}T00:00:00Z`
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? new Date(iso) : null

  if (parsed === null || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
    throw new Error(`release-date '${trimmed}' is not a date as YYYY-MM-DD. ${NOTHING}`)
  }

  return iso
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
 * Sends one request to Herald and reads the answer, without throwing: a request that got no answer
 * comes back with status 0, so each caller can say what was already written when it failed.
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

  const text = await response.text()
  let data = null
  try {
    data = text === '' ? null : JSON.parse(text)
  } catch {
    data = null
  }

  return { status: response.status, data, reason: String(data?.error ?? text).slice(0, 300) }
}

/**
 * Says how a request failed, for an error message.
 *
 * @param {{status: number, reason: string}} answer What `send` returned.
 *
 * @returns {string} `HTTP 401: invalid API key`, or `no answer: fetch failed`.
 */
function failure(answer) {
  return answer.status === 0 ? `no answer: ${answer.reason}` : `HTTP ${answer.status}: ${answer.reason}`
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
 * @throws {Error} When the upload fails for any reason but a duplicate.
 *
 * @returns {Promise<{id: string, sha256: string, meta: object|null, reused: boolean}>} The ZIP
 *          record. `sha256` is empty and `meta` null for a reused record.
 */
async function uploadZip({ fetch, base, apiKey, zip }) {
  const form = new FormData()
  form.append('file', new Blob([fs.readFileSync(zip.file)], { type: 'application/zip' }), zip.name)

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
    return { id: duplicate[1], sha256: '', meta: null, reused: true }
  }

  throw new Error(`Uploading ${zip.name} to Herald failed (${failure(answer)}). ${NOTHING}`)
}

/**
 * Publishes the ZIP as a version of the product.
 *
 * @param {object}   options
 * @param {object}   options.core  The @actions/core toolkit, for the log, the outputs and the summary.
 * @param {object}   options.env   The environment the action manifest put its inputs in.
 * @param {Function} options.fetch The fetch to use, the runtime's by default.
 * @param {string}   options.cwd   The checkout, the working directory by default.
 * @param {Date}     options.now   The current time, for the release date of a new version.
 *
 * @throws {Error} When an input is wrong, the ZIP holds another version, or Herald refuses a call.
 *
 * @returns {Promise<void>} Resolves once the version points at the ZIP, in the status asked for.
 */
async function runHeraldPublish({ core, env, fetch = globalThis.fetch, cwd = process.cwd(), now = new Date() }) {
  const version = validateVersion(env.INPUT_VERSION)
  const base = readUrl(env.INPUT_HERALD_URL)
  const product = readProduct(env.INPUT_PRODUCT)
  const status = readStatus(env.INPUT_STATUS)
  const zip = readZip(env.INPUT_ZIP, cwd)
  const changelog = readChangelogFile(env.INPUT_CHANGELOG_FILE, cwd)
  const releaseDate = readReleaseDate(env.INPUT_RELEASE_DATE)
  const apiKey = readApiKey(env.INPUT_API_KEY)
  core.setSecret(apiKey)

  const uploaded = await uploadZip({ fetch, base, apiKey, zip })
  const stored = `The ZIP is in Herald as ${uploaded.id}, and no version of ${product} was changed.`
  core.info(
    uploaded.reused
      ? `Herald already holds ${zip.name} as ${uploaded.id}: reusing it.`
      : `Uploaded ${zip.name} as ${uploaded.id} (sha256 ${uploaded.sha256}).`
  )

  // Herald reads the plugin header of the ZIP it stores. A ZIP of another version, or of another
  // plugin on another version, stops here rather than being published under this one.
  const zipVersion = uploaded.meta?.version
  if (typeof zipVersion === 'string' && zipVersion.trim() !== '' && zipVersion.trim() !== version) {
    throw new Error(
      `${zip.name} is version ${zipVersion.trim()} (${uploaded.meta.main_file ?? 'main file unknown'}), ` +
        `not ${version}, so it was not published. ${stored}`
    )
  }

  const versions = `${base}/api/v1/products/${encodeURIComponent(product)}/versions`
  const versionUrl = `${versions}/${encodeURIComponent(version)}`

  const found = await send({ fetch, url: versionUrl, apiKey })
  if (found.status !== 200 && found.status !== 404) {
    throw new Error(`Reading ${product} ${version} in Herald failed (${failure(found)}). ${stored}`)
  }

  let created = false
  if (found.status === 404) {
    // A new version starts as a draft whatever is sent, so the status goes in the update below.
    const answer = await send({
      fetch,
      url: versions,
      method: 'POST',
      apiKey,
      json: { version, zip_id: uploaded.id, release_date: releaseDate ?? `${now.toISOString().slice(0, 10)}T00:00:00Z` },
    })

    // Two runs for one version: the other created it between the read and this call.
    const raced = answer.status === 400 && /already exists/i.test(answer.reason)
    if (answer.status !== 201 && !raced) {
      throw new Error(`Creating ${product} ${version} in Herald failed (${failure(answer)}). ${stored}`)
    }

    created = answer.status === 201
  }

  // One call for the ZIP, the status and the rest: Herald writes them together, so a refused
  // update never leaves the version published with the old ZIP.
  const answer = await send({
    fetch,
    url: versionUrl,
    method: 'PATCH',
    apiKey,
    json: {
      zip_id: uploaded.id,
      status,
      ...(changelog === null ? {} : { changelog }),
      ...(releaseDate === null ? {} : { release_date: releaseDate }),
    },
  })

  if (answer.status !== 200) {
    const left = created
      ? `The version was created as a draft with the ZIP ${uploaded.id}; it is not ${status}.`
      : `The version is as it was, and the ZIP ${uploaded.id} is in Herald with no version pointing at it.`
    throw new Error(`Updating ${product} ${version} in Herald failed (${failure(answer)}). ${left}`)
  }

  const finalStatus = String(answer.data?.status ?? status)
  core.info(`${product} ${version} is ${finalStatus} in Herald with the ZIP ${uploaded.id}.`)
  core.setOutput('zip-id', uploaded.id)
  core.setOutput('sha256', uploaded.sha256)
  core.setOutput('status', finalStatus)
  core.setOutput('created', created ? 'true' : 'false')
  await core.summary
    .addRaw(
      `Herald: \`${product}\` ${version} is ${finalStatus}, ${created ? 'created' : 'updated'} with the ZIP \`${uploaded.id}\`` +
        `${uploaded.sha256 === '' ? '' : ` (sha256 \`${uploaded.sha256}\`)`}.`,
      true
    )
    .write()
}

module.exports = {
  runHeraldPublish,
  validateVersion,
  readUrl,
  readProduct,
  readStatus,
  readZip,
  readChangelogFile,
  readReleaseDate,
  readApiKey,
  NOTHING,
}
