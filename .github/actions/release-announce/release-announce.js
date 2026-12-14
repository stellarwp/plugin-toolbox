'use strict'

/**
 * Announces a release on Slack: a title line, the version's changelog entry in a code block, and a
 * link to the GitHub release.
 *
 * The entry is read from the readme.txt (or a changelog.txt) the plugin ships, because that is the
 * changelog people read. GitHub's generated pull request list stays on the release page behind the
 * link: Slack does not render its markdown, and in the channel it buried the changelog.
 *
 * readEntry and buildMessage are pure, so a test covers every branch. run reads the environment the
 * action manifest built, posts to the webhook and sets the `posted` output.
 */

const { STELLARWP_VERSION_PATTERN } = require('../../lib/versions.js')
const { readWorkingDirectory, readCheckoutFile } = require('../../lib/workspace.js')

/** Closes every warning that stops the post: nothing was posted. */
const NOTHING = 'Nothing was posted.'

/** Milliseconds before a post Slack does not answer is given up. */
const POST_TIMEOUT_MS = 30 * 1000

/**
 * Reads the changelog entry of one version.
 *
 * WordPress readmes head each entry `= [4.17.0] 2026-11-25 =`, or `= 4.17.0: November 25th, 2026 =`
 * in the older form, and the entry runs to the next header: another version, or a section such as
 * `== Upgrade Notice ==`. The character after the version has to end it (`]`, a space or `:`), so
 * 4.17.0 matches neither 4.17.0.1 nor 4.17.0-beta.1. When the file has a `== Changelog ==` section, only that section is
 * searched, so a heading elsewhere in the readme that starts with a version is not taken for an
 * entry. Blank lines inside the entry are dropped.
 *
 * @param {string|null} text    The file's contents, or null when there is none.
 * @param {string}      version The version, e.g. 4.17.0.
 *
 * @returns {string} The entry's lines, or an empty string when the file has none for the version.
 */
function readEntry(text, version) {
  if (text === null) {
    return ''
  }

  let lines = text.split(/\r?\n/)
  const changelog = lines.findIndex((line) => /^==\s*Changelog\s*==/i.test(line))

  if (changelog !== -1) {
    lines = lines.slice(changelog + 1)
  }

  const entry = []
  let found = false

  for (const line of lines) {
    if (line.startsWith('=')) {
      // A `==` heading ends the Changelog section, so a later section is never searched.
      if (found || (changelog !== -1 && line.startsWith('=='))) {
        break
      }

      const header = line.replace(/^=\s*\[?/, '')
      found = header.startsWith(version) && /^([\]\s:]|$)/.test(header.slice(version.length))
      continue
    }

    if (found && line.trim() !== '') {
      entry.push(line)
    }
  }

  return entry.join('\n')
}

/**
 * Escapes the three characters Slack reads as control characters in message text, inside a code
 * block too.
 *
 * @param {string} text The text to post.
 *
 * @returns {string} The text, safe to put in a message.
 */
function escapeSlack(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Builds the message text.
 *
 * @param {object} options
 * @param {string} options.name       The plugin's name, as the title shows it.
 * @param {string} options.emoji      An emoji code to lead the title with, such as `:givewp:`. Empty for none.
 * @param {string} options.version    The version released.
 * @param {string} options.entry      The changelog entry. Empty leaves the code block out.
 * @param {string} options.releaseUrl The GitHub release page.
 *
 * @returns {string} The text of the Slack message.
 */
function buildMessage({ name, emoji, version, entry, releaseUrl }) {
  const prefix = emoji ? `${emoji} ` : ''
  const parts = [`${prefix}*${escapeSlack(`${name} ${version}`)} has just been released! 🎉*`]

  if (entry !== '') {
    parts.push('```\n' + escapeSlack(entry) + '\n```')
  }

  parts.push(`<${releaseUrl}|View the release and its pull requests>`)

  return parts.join('\n')
}

/**
 * Announces the release, sets the `posted` output and adds one item to the job summary.
 *
 * A post that fails, or an input that is wrong, is a warning, not a failed step: by the time this
 * runs the release is out, and a deploy that shows as failed over a Slack message sends someone to
 * look for a problem that is not there.
 *
 * @param {object}   options
 * @param {object}   options.core      The @actions/core toolkit, for the log, the output and the summary.
 * @param {object}   options.env       The environment the action manifest put its inputs in.
 * @param {Function} options.fetchImpl The fetch to post with.
 *
 * @returns {Promise<void>}
 */
async function run({ core, env, fetchImpl = globalThis.fetch }) {
  let posted = false

  try {
    posted = await announce({ core, env, fetchImpl })
  } catch (error) {
    // A wrong input is a warning too: the release is out, and the template only announces on the
    // run that published it, so a failed step here would be followed by a green rerun that skips
    // the announcement anyway. The summary item is what says the release was not announced.
    core.warning(`${error.message} The release is not affected.`)
  }

  core.setOutput('posted', String(posted))
  await core.summary
    .addRaw(`- **Slack announcement:** ${posted ? 'posted' : 'not posted, see the warning in the run'}.`, true)
    .write()
}

/**
 * Reads the inputs, builds the message and posts it.
 *
 * @param {object}   options
 * @param {object}   options.core      The @actions/core toolkit, for the log.
 * @param {object}   options.env       The environment the action manifest put its inputs in.
 * @param {Function} options.fetchImpl The fetch to post with.
 *
 * @throws {Error} When an input is missing or not valid.
 *
 * @returns {Promise<boolean>} Whether Slack accepted the message.
 */
async function announce({ core, env, fetchImpl }) {
  const webhook = String(env.INPUT_WEBHOOK ?? '').trim()
  const releaseUrl = String(env.INPUT_RELEASE_URL ?? '').trim()
  const name = String(env.INPUT_NAME ?? '').trim()

  if (webhook === '') {
    throw new Error(`No webhook was given. Pass the Slack incoming webhook URL, usually from a secret. ${NOTHING}`)
  }

  if (releaseUrl === '') {
    throw new Error(`No release-url was given. Pass release-publish's release-url output. ${NOTHING}`)
  }

  if (name === '') {
    throw new Error(`No name was given. Pass the name the title should show. ${NOTHING}`)
  }

  // A release tag may carry a leading v. The readme heads its entries without one.
  const version = String(env.INPUT_VERSION ?? '').trim().replace(/^v/, '')

  if (!STELLARWP_VERSION_PATTERN.test(version)) {
    throw new Error(
      `'${version}' is not a version this action can announce. It takes three or four numeric parts, ` +
        `such as 4.17.0 or 4.17.0.1, with no pre-release suffix. ${NOTHING}`
    )
  }

  // An entry passed in, such as the changelogger's get-changelog-contents output, is used as it is.
  // Otherwise it is read from the file, which suits a readme in either `=` header form.
  let entry = String(env.INPUT_ENTRY ?? '').trim()

  if (entry === '') {
    const cwd = readWorkingDirectory(env.INPUT_WORKING_DIRECTORY, { what: NOTHING })
    const file = String(env.INPUT_CHANGELOG_FILE ?? '').trim() || 'readme.txt'
    entry = readEntry(readCheckoutFile(cwd, file), version)

    if (entry === '') {
      core.warning(`${file} has no changelog entry for ${version}. The announcement posts without one.`)
    }
  }

  const text = buildMessage({ name, emoji: String(env.INPUT_EMOJI ?? '').trim(), version, entry, releaseUrl })

  let posted = false
  try {
    const response = await fetchImpl(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    })

    posted = response.ok

    if (!posted) {
      core.warning(`Slack answered ${response.status}: ${(await response.text()).slice(0, 200)}. The release is not affected.`)
    }
  } catch (error) {
    core.warning(`The announcement could not be sent: ${error.message}. The release is not affected.`)
  }

  return posted
}

module.exports = { run, readEntry, escapeSlack, buildMessage }
