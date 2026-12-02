'use strict'

/**
 * Reads of the GitHub API shared by the toolbox actions, through the Octokit actions/github-script
 * supplies. Loaded by a path relative to each action's directory, like versions.js.
 */

/**
 * Reads `GITHUB_REPOSITORY` as owner and name.
 *
 * @param {object} env  The environment.
 * @param {string} what What was not done, to close the message, e.g. `Nothing was merged.`
 *
 * @throws {Error} When it is not set.
 *
 * @returns {{owner: string, repo: string}} The repository.
 */
function readRepository(env, what) {
  const [owner, repo] = String(env.GITHUB_REPOSITORY || '').split('/')

  if (!owner || !repo) {
    throw new Error(`GITHUB_REPOSITORY is not set, so the action does not know which repository to work on. ${what}`)
  }

  return { owner, repo }
}

/**
 * Whether an Octokit error is the API saying a thing does not exist.
 *
 * @param {Error} error The error.
 *
 * @returns {boolean} True for a 404.
 */
function isNotFound(error) {
  return error?.status === 404
}

/**
 * Reads a tag of the repository: the commit it points at.
 *
 * @param {object} options
 * @param {object} options.github  The Octokit github-script supplies.
 * @param {string} options.owner   The repository owner.
 * @param {string} options.repo    The repository name.
 * @param {string} options.version The tag, a version.
 * @param {string} options.what    What was not done, to close the error message.
 *
 * @throws {Error} When a read fails for any reason but 404, so an API error is never taken for an
 *                 absent tag.
 *
 * @returns {Promise<string|null>} The commit the tag points at, through the tag object when the tag
 *          is annotated; null when there is no such tag.
 */
async function readTag({ github, owner, repo, version, what }) {
  let ref
  try {
    ref = (await github.rest.git.getRef({ owner, repo, ref: `tags/${version}` })).data
  } catch (error) {
    if (isNotFound(error)) {
      return null
    }

    throw new Error(`Reading tag ${version} failed (HTTP ${error.status}): ${error.message}. ${what}`)
  }

  if (ref.object.type !== 'tag') {
    return ref.object.sha
  }

  // An annotated tag is an object of its own; the commit is what it points at.
  try {
    return (await github.rest.git.getTag({ owner, repo, tag_sha: ref.object.sha })).data.object.sha
  } catch (error) {
    throw new Error(`Reading the tag object of ${version} failed (HTTP ${error.status}): ${error.message}. ${what}`)
  }
}

/**
 * Whether a tag of the repository exists.
 *
 * @param {object} options Passed to readTag.
 *
 * @throws {Error} When the read fails for any reason but 404.
 *
 * @returns {Promise<boolean>} Whether the tag exists.
 */
async function tagExists(options) {
  return (await readTag(options)) !== null
}

/**
 * The address of the repository on GitHub, for the links of a job summary.
 *
 * @param {object} env                The environment. `GITHUB_SERVER_URL` is where GitHub answers.
 * @param {{owner: string, repo: string}} repository What `readRepository` returned.
 *
 * @returns {string} The address, without a trailing slash.
 */
function repositoryUrl(env, { owner, repo }) {
  const server = String(env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '')

  return `${server}/${owner}/${repo}`
}

/**
 * A Markdown link that shows its text as it is written and opens the whole address.
 *
 * A branch name or a slug can hold characters Markdown reads as formatting or as the end of the
 * link: a `]` in the text and a `)` in the address both close it early. The parentheses of the
 * address are encoded. The text gets a backslash before every character CommonMark and GFM read
 * in the middle of a line: the backslash, the backtick, `*`, `_`, `[`, `]`, `<`, `&` (an entity)
 * and `~` (a strikethrough). The others only count at the start of a line or in a table, where
 * the text of a link never is.
 *
 * @param {string} text The text of the link.
 * @param {string} href The address it opens.
 *
 * @returns {string} The link.
 */
function markdownLink(text, href) {
  const shown = String(text).replace(/[\\`*_[\]<&~]/g, '\\$&')
  const address = String(href).replace(/\(/g, '%28').replace(/\)/g, '%29')

  return `[${shown}](${address})`
}

/**
 * A Markdown code span that shows its text as it is written, backticks included.
 *
 * A code span ends at the first run of backticks as long as the one that opened it, so the
 * delimiter is one backtick longer than the longest run in the text. A text that starts or ends
 * with a backtick gets a space on each side, which Markdown drops.
 *
 * @param {string} text The text to show, a file name for instance.
 *
 * @returns {string} The code span.
 */
function codeSpan(text) {
  const shown = String(text)
  const longest = Math.max(0, ...(shown.match(/`+/g) ?? []).map((run) => run.length))
  const delimiter = '`'.repeat(longest + 1)
  const space = shown.startsWith('`') || shown.endsWith('`') ? ' ' : ''

  return `${delimiter}${space}${shown}${space}${delimiter}`
}

/**
 * A branch as a Markdown link to its page, for a job summary.
 *
 * @param {string} url    What `repositoryUrl` returned.
 * @param {string} branch The branch name. Its slashes stay slashes in the address.
 *
 * @returns {string} The link, with the branch name as its text.
 */
function branchLink(url, branch) {
  return markdownLink(branch, `${url}/tree/${branch.split('/').map(encodeURIComponent).join('/')}`)
}

/**
 * A commit as a Markdown link to its page, for a job summary.
 *
 * @param {string} url What `repositoryUrl` returned.
 * @param {string} sha The full commit SHA.
 *
 * @returns {string} The link, with the first seven characters of the SHA as its text.
 */
function commitLink(url, sha) {
  return markdownLink(sha.slice(0, 7), `${url}/commit/${sha}`)
}

module.exports = { readRepository, isNotFound, readTag, tagExists, repositoryUrl, markdownLink, codeSpan, branchLink, commitLink }
