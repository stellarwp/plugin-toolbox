'use strict'

/**
 * Lists the newest WordPress X.Y releases, each at its latest patch, for a test matrix.
 *
 * pickVersions is pure, so a test covers every rule without a network. runWpTestMatrix reads the
 * input, asks WordPress.org and writes the `versions` output.
 */

const { compareVersions } = require('../../lib/versions.js')

/** The WordPress.org endpoint that offers the latest patch of every X.Y branch that still gets security fixes. */
const VERSION_CHECK_URL = 'https://api.wordpress.org/core/version-check/1.7/'

/** A WordPress release: two or three numeric parts. A beta or RC such as `7.2-RC1` is not one. */
const RELEASE_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)(\.(0|[1-9]\d*))?$/

/** How long the request to api.wordpress.org may take, in milliseconds, before the step fails. */
const LOOKUP_TIMEOUT = 10000

/** Attempts at the request, so one dropped connection does not fail every test workflow that runs. */
const ATTEMPTS = 3

/** The wait after a failed attempt, times the attempt's number: 2s, then 4s, so a short outage can pass. */
const RETRY_DELAY = 2000

/**
 * Waits before the next attempt.
 *
 * @param {number} ms How long to wait, in milliseconds.
 *
 * @returns {Promise<void>} Resolves once the time has passed.
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Reads the `count` input.
 *
 * @param {string} value The input value.
 *
 * @throws {Error} When it is not a whole number of at least 1.
 *
 * @returns {number} How many releases to list.
 */
function readCount(value) {
  const trimmed = String(value ?? '').trim()

  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`count must be a whole number of at least 1, such as 3, got '${trimmed}'.`)
  }

  return Number(trimmed)
}

/**
 * Picks the newest X.Y releases from the offers of the version check.
 *
 * The version check offers each X.Y branch once, at its latest patch, but the latest release is
 * offered twice (`upgrade` and `autoupdate`). Grouping by X.Y and keeping the highest patch holds
 * whatever the order or the duplicates, so an answer listing 7.1.2 and 7.1.4 still gives 7.1.4.
 *
 * @param {object[]} offers The `offers` of the version check.
 * @param {number}   count  How many releases to list.
 *
 * @returns {string[]} Full versions, newest first, e.g. `['7.1.5', '7.0.9', '6.9.12']`. Shorter than
 *                     `count` when WordPress.org offers fewer.
 */
function pickVersions(offers, count) {
  const latestPerBranch = new Map()

  for (const offer of Array.isArray(offers) ? offers : []) {
    const version = offer?.version
    if (typeof version !== 'string' || !RELEASE_PATTERN.test(version)) {
      continue
    }

    const branch = version.split('.').slice(0, 2).join('.')
    const known = latestPerBranch.get(branch)
    if (known === undefined || compareVersions(version, known) > 0) {
      latestPerBranch.set(branch, version)
    }
  }

  return [...latestPerBranch.values()].sort((a, b) => compareVersions(b, a)).slice(0, count)
}

/**
 * Asks the WordPress.org version check for its offers, trying again after a failure. It waits 2s
 * before the second attempt and 4s before the third, and not at all after the last one.
 *
 * @param {Function} fetchImpl What `fetch` to use; a test passes a stand-in.
 * @param {Function} sleep     What waits between attempts; a test passes a stand-in.
 *
 * @throws {Error} When every attempt fails.
 *
 * @returns {Promise<object[]>} The offers, or an empty list when the answer has none.
 */
async function fetchOffers(fetchImpl, sleep) {
  let lastError

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const response = await fetchImpl(VERSION_CHECK_URL, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT) })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const body = await response.json()
      return Array.isArray(body?.offers) ? body.offers : []
    } catch (error) {
      lastError = error
      if (attempt < ATTEMPTS) {
        await sleep(attempt * RETRY_DELAY)
      }
    }
  }

  throw new Error(`Looking up the WordPress releases at ${VERSION_CHECK_URL} failed (${lastError.message}).`)
}

/**
 * Reads the input, looks the releases up and writes the `versions` output.
 *
 * Fewer releases than asked for fails the step rather than shrinking the matrix, so a bad answer
 * from WordPress.org cannot quietly test less than the caller asked for.
 *
 * @param {object}   options
 * @param {object}   options.core      The @actions/core toolkit, for the log, the output and the summary.
 * @param {object}   options.env       The environment the action manifest put its inputs in.
 * @param {Function} options.fetchImpl What `fetch` to use; a test passes a stand-in.
 * @param {Function} options.sleep     What waits between attempts; a test passes a stand-in.
 *
 * @throws {Error} When `count` is refused, the lookup fails, or WordPress.org offers fewer releases.
 *
 * @returns {Promise<void>} Resolves once the output and the summary are written.
 */
async function runWpTestMatrix({ core, env, fetchImpl = globalThis.fetch, sleep = wait }) {
  const count = readCount(env.INPUT_COUNT)
  const versions = pickVersions(await fetchOffers(fetchImpl, sleep), count)

  if (versions.length < count) {
    throw new Error(
      `Asked for ${count} WordPress releases, but ${VERSION_CHECK_URL} offers ${versions.length}: ${JSON.stringify(versions)}.`
    )
  }

  const json = JSON.stringify(versions)
  core.setOutput('versions', json)
  core.info(`WordPress test matrix: ${json}`)
  await core.summary.addRaw(`## WordPress test matrix: \`${json}\``, true).write()
}

module.exports = { runWpTestMatrix, pickVersions, readCount, VERSION_CHECK_URL }
