'use strict'

/**
 * Merges a release: the release branch into the base branch (`main`, or `master` where that is the
 * name), then the base branch back into develop. Publishing the GitHub release is the caller's,
 * after this action and its build, at the commit this one leaves on the base (`base-sha`).
 *
 * runMerge checks the inputs and the version against the repository's tags, then asks GitHub for
 * the two merges. It makes each merge on a temporary branch first. When both merge commits exist,
 * it moves the base and develop to them in one update, and GitHub moves both branches or neither.
 * A conflict in either merge leaves the base and develop as they were.
 *
 * When the release branch has an open pull request into the base, the base receives the release
 * through the merge of that pull request, so GitHub applies the rules of the base to it. Both
 * merges are still tried on temporary branches first. Then the pull request is merged, and its
 * merge commit is merged into develop.
 *
 * Everything goes through the Octokit github-script supplies: the action reads and writes no
 * checkout, so a test runs it against a recorded client and asserts the requests.
 *
 * Every step is safe to run again after a late failure. A branch that already holds the release
 * has nothing to merge. A run that finds the base and develop in that state writes nothing: it
 * creates no temporary branch either.
 */

const { validateVersion: validateReleaseVersion } = require('../../lib/versions.js')
const { readRepository, isNotFound, readTag, repositoryUrl, branchLink, markdownLink } = require('../../lib/github.js')
const { readVersionFiles, versionIn } = require('../../lib/puprc.js')

/**
 * Reads the version to release: the shared rule, with this action's closing line.
 *
 * @param {string} version The `version` input.
 *
 * @throws {Error} When it is empty or not three or four numeric parts.
 *
 * @returns {string} The version, without surrounding whitespace.
 */
function validateVersion(version) {
  return validateReleaseVersion(version, 'Nothing was merged.')
}

/**
 * Checks the shape of a branch input. Whether the repository has the branch is checked against the
 * API, in runMerge.
 *
 * @param {string}  branch           The input value.
 * @param {string}  input            Which input it is, for the message: `branch`, `base-branch` or
 *                                   `develop-branch`.
 * @param {object}  options
 * @param {boolean} options.optional Whether an empty value is allowed, for `develop-branch`: a
 *                                   repository without a develop branch leaves it empty.
 *
 * @throws {Error} When it is empty and required, or a full ref.
 *
 * @returns {string|null} The branch name, without surrounding whitespace; null for an empty
 *          optional one.
 */
function validateBranch(branch, input, { optional = false } = {}) {
  const trimmed = String(branch ?? '').trim()

  if (trimmed === '') {
    if (optional) {
      return null
    }
    throw new Error(`No ${input} was given: pass a branch name, such as release/M26.test. Nothing was merged.`)
  }

  if (trimmed.startsWith('refs/')) {
    throw new Error(
      `Refusing ${input} '${trimmed}': pass the branch name, e.g. '${trimmed.replace(/^refs\/heads\//, '')}'. ` +
        'Nothing was merged.'
    )
  }

  return trimmed
}

/** A full commit hash, the only form `head` takes: a branch name would be read at run time again. */
const COMMIT_PATTERN = /^[0-9a-f]{40}$/

/**
 * Reads the `head` input: the commit the release branch has to be at, or nothing.
 *
 * A deploy that waits for an approval merges the branch's tip when the approval comes, which may
 * not be the commit the run was started on. The caller passes that commit (`github.sha` in a
 * workflow_dispatch run) and a branch that moved in between is refused instead of merged.
 *
 * @param {string} head The input value.
 *
 * @throws {Error} When it is neither empty nor a full commit hash.
 *
 * @returns {string|null} The hash, lower-cased, or null for an empty value.
 */
function readHead(head) {
  const trimmed = String(head ?? '')
    .trim()
    .toLowerCase()

  if (trimmed === '') {
    return null
  }

  if (!COMMIT_PATTERN.test(trimmed)) {
    throw new Error(
      `head '${trimmed}' is not a full commit hash. Pass the commit the release branch has to be at, ` +
        'such as github.sha, or leave it empty. Nothing was merged.'
    )
  }

  return trimmed
}

/** A pull request number: digits only, and not zero. */
const PULL_NUMBER_PATTERN = /^[1-9][0-9]*$/

/**
 * Reads the `pr` input: the number of the release's pull request, or nothing.
 *
 * @param {string} pr The input value.
 *
 * @throws {Error} When it is neither empty nor a number.
 *
 * @returns {number|null} The number, or null for an empty value.
 */
function readPullNumber(pr) {
  const trimmed = String(pr ?? '').trim()

  if (trimmed === '') {
    return null
  }

  if (!PULL_NUMBER_PATTERN.test(trimmed)) {
    throw new Error(
      `pr '${trimmed}' is not a pull request number. Leave pr empty, or pass the number alone, such as 123. ` +
        'Nothing was merged.'
    )
  }

  return Number(trimmed)
}

/**
 * The message of a merge commit.
 *
 * @param {string} from The branch merged.
 * @param {string} into The branch it was merged into.
 *
 * @returns {string} The message.
 */
function mergeMessage(from, into) {
  return `Merge ${from} into ${into}`
}

/**
 * Whether a failed merge request is GitHub reporting a conflict, as opposed to any other refusal.
 *
 * The merge endpoint answers 409 for two things: a conflict between the branches, and a base that
 * moved while the merge was being made. Only the first is a conflict for a person to resolve.
 *
 * @param {Error} error The Octokit error.
 *
 * @returns {boolean} True for a conflict.
 */
function isConflict(error) {
  return error?.status === 409 && /conflict/i.test(String(error.message))
}

/**
 * Checks the version against the repository's tags before anything is merged.
 *
 * A version that was never tagged is the common case. One whose tag exists with a published release
 * may be a retry after a late failure; runMerge decides that by checking that the tag contains the
 * branch. One whose tag exists without a release would make the publish reuse whatever commit the
 * tag points at, so it is refused here, with the base and develop untouched.
 *
 * @param {object} options
 * @param {object} options.github  The Octokit github-script supplies.
 * @param {string} options.owner   The repository owner.
 * @param {string} options.repo    The repository name.
 * @param {string} options.version The version, validated.
 *
 * @throws {Error} When the tag exists without a release, or a read fails for any reason but 404.
 *
 * @returns {Promise<{tagged: boolean, tagSha: string|null, releaseUrl: string|null}>} Whether the
 *          tag exists, the commit it points at, and the published release's URL when it does.
 */
async function runPreflight({ github, owner, repo, version }) {
  const tagSha = await readTag({ github, owner, repo, version, what: 'Nothing was merged.' })
  if (tagSha === null) {
    return { tagged: false, tagSha: null, releaseUrl: null }
  }

  try {
    const { data: release } = await github.rest.repos.getReleaseByTag({ owner, repo, tag: version })

    return { tagged: true, tagSha, releaseUrl: release.html_url }
  } catch (error) {
    if (isNotFound(error)) {
      throw new Error(
        `The tag ${version} already exists, but there is no published release for it, so publishing ` +
          'would release whatever commit the tag points at. Delete the tag or release another ' +
          'version. Nothing was merged.'
      )
    }

    throw new Error(
      `Reading the release for ${version} failed (HTTP ${error.status}): ${error.message}. Nothing was merged.`
    )
  }
}

/**
 * Checks that the repository has a branch, and reads its tip.
 *
 * Read before any file is read from the branch: a 404 on a file read cannot tell a missing file
 * from a missing branch.
 *
 * @param {object} options
 * @param {object} options.github The Octokit github-script supplies.
 * @param {string} options.owner  The repository owner.
 * @param {string} options.repo   The repository name.
 * @param {string} options.branch The branch name.
 *
 * @throws {Error} When the repository has no such branch, or the read fails.
 *
 * @returns {Promise<string>} The commit the branch points at.
 */
async function readBranchTip({ github, owner, repo, branch }) {
  try {
    return (await github.rest.repos.getBranch({ owner, repo, branch })).data.commit.sha
  } catch (error) {
    if (isNotFound(error)) {
      throw new Error(`'${branch}' is not a branch of ${owner}/${repo}. Nothing was merged.`)
    }

    throw new Error(`Reading branch ${branch} failed (HTTP ${error.status}): ${error.message}. Nothing was merged.`)
  }
}

/**
 * Reads a file from a branch of the repository.
 *
 * @param {object} options
 * @param {object} options.github  The Octokit github-script supplies.
 * @param {string} options.owner   The repository owner.
 * @param {string} options.repo    The repository name.
 * @param {string} options.where   Where the file is read, for the message, e.g. `on release/M26.test`.
 * @param {string} options.ref     The commit to read at: the branch's tip as it was read, or a
 *                                 merge commit. It is a hash, so every read sees the same commit
 *                                 whatever is pushed to the branch meanwhile.
 * @param {string} options.file    The path in the repository.
 * @param {string} options.closing The sentence that closes the error message.
 *
 * @throws {Error} When the read fails for any reason but 404.
 *
 * @returns {Promise<string|null>} The contents, or null when the commit has no such file (or the
 *          path is a directory).
 */
async function fileAt({ github, owner, repo, where, ref, file, closing }) {
  let data
  try {
    data = (await github.rest.repos.getContent({ owner, repo, path: file, ref })).data
  } catch (error) {
    if (isNotFound(error)) {
      return null
    }

    throw new Error(`Reading ${file} ${where} failed (HTTP ${error.status}): ${error.message}. ${closing}`)
  }

  if (Array.isArray(data) || data.type !== 'file') {
    return null
  }

  return Buffer.from(data.content, 'base64').toString('utf8')
}

/**
 * Checks that a commit holds the version to release in every file its .puprc lists under
 * paths.versions. The tag and the title of the release come from `version`, so a commit that holds
 * another version would publish the code under the wrong version.
 *
 * The step checks the release branch first, then the commit that it builds. A merge can take a
 * version line from the base when the base changed that line after the branch was prepared.
 *
 * @param {object} options
 * @param {object} options.github  The Octokit github-script supplies.
 * @param {string} options.owner   The repository owner.
 * @param {string} options.repo    The repository name.
 * @param {string} options.ref     The commit to read the files at, a hash.
 * @param {string} options.version The version to release, validated.
 * @param {string} options.subject What the commit is, to open the message of a version that
 *                                 differs, e.g. `release/M26.test`.
 * @param {string} options.where   Where a file is read, for the other messages, e.g.
 *                                 `on release/M26.test`.
 * @param {Function} options.advice Given the version found, the sentences after the one that
 *                                 names it: why the version differs, and what to do about it.
 * @param {string} options.closing The sentence that closes every message.
 *
 * @throws {Error} When the commit has no usable .puprc, a version file holds no version, or any of
 *                 them holds a different version.
 *
 * @returns {Promise<void>} Resolves when every version file holds `version`.
 */
async function assertCommitHoldsVersion({ github, owner, repo, ref, version, subject, where, advice, closing }) {
  const read = (file) => fileAt({ github, owner, repo, where, ref, file, closing })
  const files = readVersionFiles(await read('.puprc'), closing)

  for (const { file, regex } of files) {
    const content = await read(file)
    if (content === null) {
      throw new Error(`${file}, which .puprc lists under paths.versions, is not ${where}. ${closing}`)
    }

    let found
    try {
      found = versionIn(content, regex)
    } catch (error) {
      throw new Error(
        `The regex .puprc gives for ${file} (${regex}) is not one JavaScript accepts: ${error.message}. ${closing}`
      )
    }
    if (found === null) {
      throw new Error(`${file} ${where} holds no version where .puprc expects one (${regex}). ${closing}`)
    }
    if (found !== version) {
      throw new Error(`${subject} holds ${found} in ${file}, not ${version}${advice(found)} ${closing}`)
    }
  }
}

/**
 * Checks that the version to release is the one the release branch holds, in every file .puprc lists
 * under paths.versions. A value other than what release-prep wrote into the branch would publish
 * the code under the wrong version.
 *
 * @param {object} options
 * @param {object} options.github  The Octokit github-script supplies.
 * @param {string} options.owner   The repository owner.
 * @param {string} options.repo    The repository name.
 * @param {string} options.branch  The release branch, for the messages.
 * @param {string} options.ref     The commit to read the files at: the branch's tip as it was read.
 * @param {string} options.version The version to release, validated.
 *
 * @throws {Error} When the branch has no usable .puprc, a version file holds no version, or any of
 *                 them holds a different version.
 *
 * @returns {Promise<void>} Resolves when every version file holds `version`.
 */
function assertBranchHoldsVersion({ github, owner, repo, branch, ref, version }) {
  return assertCommitHoldsVersion({
    github,
    owner,
    repo,
    ref,
    version,
    subject: branch,
    where: `on ${branch}`,
    advice: () =>
      '. The version to release has to be the one the branch was prepared with; check the version, or prepare the ' +
      'branch again.',
    closing: 'Nothing was merged.',
  })
}

/**
 * Whether one commit contains another. runMerge asks two questions with it:
 *
 * - Does the tag of a published version contain the release branch?
 * - Does the tip of the base, or of develop, already contain the commit that is about to be merged
 *   into it?
 *
 * @param {object} options
 * @param {object} options.github The Octokit github-script supplies.
 * @param {string} options.owner  The repository owner.
 * @param {string} options.repo   The repository name.
 * @param {string} options.branch The branch, for the message.
 * @param {string} options.ref    The branch's tip as it was read, a hash: what the commit has to
 *                                contain, so a push to the branch meanwhile changes nothing here.
 * @param {string} options.sha    The commit; a hash rather than the tag's name, which a branch of
 *                                the same name would shadow.
 *
 * @throws {Error} When the comparison fails.
 *
 * @returns {Promise<boolean>} True when the commit is the branch's tip or descends from it.
 */
async function commitContainsBranch({ github, owner, repo, branch, ref, sha }) {
  try {
    const { data } = await github.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${ref}...${sha}` })

    return data.status === 'ahead' || data.status === 'identical'
  } catch (error) {
    throw new Error(`Comparing ${branch} with ${sha} failed (HTTP ${error.status}): ${error.message}. Nothing was merged.`)
  }
}

/**
 * Whether a commit is the one that merged the branch: its second parent is the branch's tip. The
 * merge endpoint and a `git merge` made on the base both write the base's old tip as the first
 * parent and the branch's tip as the second.
 *
 * A commit pushed on top of that merge commit, bump or not, has other parents. So does a commit
 * pushed on top of a base that was fast-forwarded to the branch: its first parent is the branch's
 * tip, and that commit did not merge the branch.
 *
 * @param {object} options
 * @param {object} options.github The Octokit github-script supplies.
 * @param {string} options.owner  The repository owner.
 * @param {string} options.repo   The repository name.
 * @param {string} options.branch The branch, for the message.
 * @param {string} options.ref    The branch's tip as it was read, a hash.
 * @param {string} options.sha    The commit to read, a hash: the base's tip as it was read.
 *
 * @throws {Error} When the read fails.
 *
 * @returns {Promise<boolean>} True when `ref` is the commit's second parent.
 */
async function commitMergesBranch({ github, owner, repo, branch, ref, sha }) {
  try {
    const { data } = await github.rest.repos.getCommit({ owner, repo, ref: sha })

    return data.parents?.[1]?.sha === ref
  } catch (error) {
    throw new Error(`Reading ${sha} to check it merged ${branch} failed (HTTP ${error.status}): ${error.message}. Nothing was merged.`)
  }
}

/**
 * Reads the pull request that the `pr` input names, and checks that it is the release's: from the
 * release branch, a branch of this repository, into the base.
 *
 * A run started on the base branch names the release by its pull request. A pull request that is
 * already merged is a retry, and by then the repository may have deleted the release branch.
 *
 * @param {object} options
 * @param {object} options.github The Octokit github-script supplies.
 * @param {string} options.owner  The repository owner.
 * @param {string} options.repo   The repository name.
 * @param {number} options.number The pull request number.
 * @param {string} options.branch The release branch that the pull request has to come from.
 * @param {string} options.base   The base branch that the pull request has to target.
 *
 * @throws {Error} When the repository has no such pull request, the pull request is another
 *                 branch's, targets another base, comes from a fork or was closed without being
 *                 merged, or the read fails.
 *
 * @returns {Promise<object>} The pull request, open or merged.
 */
async function readPull({ github, owner, repo, number, branch, base }) {
  let pull
  try {
    pull = (await github.rest.pulls.get({ owner, repo, pull_number: number })).data
  } catch (error) {
    if (isNotFound(error)) {
      throw new Error(`Pull request #${number} was not found in ${owner}/${repo}. Nothing was merged.`)
    }

    // A private repository answers 403 to a token that may not read pull requests.
    const permission = error?.status === 403 ? ' The job needs `pull-requests: read` for that read.' : ''
    throw new Error(
      `Reading pull request #${number} failed (HTTP ${error?.status}): ${githubAnswer(error)}.${permission} Nothing was merged.`
    )
  }

  if (pull.base.ref !== base) {
    throw new Error(`Pull request #${number} targets ${pull.base.ref}, not ${base}, the base branch of this step. Nothing was merged.`)
  }
  // A fork's branch can have the name of the release branch. The release was prepared on a branch
  // of this repository.
  if (pull.head.repo?.full_name !== `${owner}/${repo}`) {
    const from = pull.head.repo?.full_name ?? 'a repository that no longer exists'
    throw new Error(`Pull request #${number} comes from ${from}, not from a branch of ${owner}/${repo}. Nothing was merged.`)
  }
  if (pull.head.ref !== branch) {
    throw new Error(
      `Pull request #${number} is the pull request of ${pull.head.ref}, not of ${branch}, the branch this step was given. ` +
        'Nothing was merged.'
    )
  }
  if (pull.state !== 'open' && !pull.merged) {
    throw new Error(
      `Pull request #${number} was closed without being merged. Reopen it, or pass the pull request that replaced it. ` +
        'Nothing was merged.'
    )
  }

  return pull
}

/**
 * Looks for the open pull request from the release branch into the base.
 *
 * The `head` filter names the owner and the branch. A fork that the same owner has can hold a
 * branch of that name, so the pull request is the one whose branch is in this repository. The list
 * is read page by page until that pull request is found.
 *
 * A token that may not list pull requests gets a 403 or a 404 in a private repository. The step
 * then warns and goes on as for a release with no pull request. So a caller whose job only has
 * `contents: write` keeps working where the base takes a merge without a pull request.
 *
 * @param {object} options
 * @param {object} options.github        The Octokit github-script supplies.
 * @param {object} options.core          The @actions/core toolkit.
 * @param {string} options.owner         The repository owner.
 * @param {string} options.repo          The repository name.
 * @param {string} options.branch        The release branch.
 * @param {string} options.base          The base branch.
 * @param {string} options.nothingMerged The sentence that closes the error message.
 *
 * @throws {Error} When the read fails for any reason but a missing permission.
 *
 * @returns {Promise<{pull: object|null, refused: number|null}>} The pull request, or null when
 *          there is none. `refused` is the HTTP status when the token may not list pull requests.
 */
async function findOpenPull({ github, core, owner, repo, branch, base, nothingMerged }) {
  try {
    const pages = github.paginate.iterator(github.rest.pulls.list, {
      owner,
      repo,
      state: 'open',
      head: `${owner}:${branch}`,
      base,
      per_page: 100,
    })
    for await (const { data } of pages) {
      const found = data.find((candidate) => candidate.head.repo?.full_name === `${owner}/${repo}`)
      if (found !== undefined) {
        return { pull: found, refused: null }
      }
    }

    return { pull: null, refused: null }
  } catch (error) {
    if (error?.status === 403 || error?.status === 404) {
      core.warning(
        `The pull requests of ${owner}/${repo} could not be listed (HTTP ${error.status}): ${githubAnswer(error)}. ` +
          `The step goes on as if ${branch} had no pull request into ${base}. To merge a release through its pull ` +
          'request, give the job `pull-requests: read`.'
      )

      return { pull: null, refused: error.status }
    }

    throw new Error(
      `Looking for the pull request of ${branch} into ${base} failed (HTTP ${error?.status}): ${githubAnswer(error)}. ${nothingMerged}`
    )
  }
}

/**
 * Looks for the commit that merged the release's pull request, on a retry that finds the release on
 * the base and another commit on top of it.
 *
 * The merge of a pull request and the move of develop are two writes. When the second one fails,
 * another pull request can reach the base before the next run. The base's tip is then not the
 * commit that merged the release branch, but the merged pull request still names that commit.
 *
 * A run without the `pr` input uses this search. With the input, runMerge reads the merge commit
 * from the pull request that the input names. The pull request here is a merged one among the
 * closed pull requests from the release branch into the base. It has to come from a branch of
 * this repository and be at the release branch's tip that runMerge read. The list is read page by
 * page, and each pull request that fits is checked until one passes.
 *
 * The commit is used only when it merged the release branch, so its second parent is the release
 * branch's tip, and when the base contains it.
 *
 * @param {object}      options
 * @param {object}      options.github        The Octokit github-script supplies.
 * @param {string}      options.owner         The repository owner.
 * @param {string}      options.repo          The repository name.
 * @param {string}      options.branch        The release branch.
 * @param {string}      options.base          The base branch.
 * @param {string}      options.branchSha     The release branch's tip as it was read.
 * @param {string}      options.baseTip       The base's tip as it was read.
 * @param {string}      options.nothingMerged The sentence that closes the error message.
 *
 * @throws {Error} When the closed pull requests cannot be listed for any reason but a missing
 *                 permission, or a commit read or a comparison fails.
 *
 * @returns {Promise<{sha: string, number: number}|null>} The merge commit and the number of its pull
 *          request, or null when no merged pull request names a commit that passes both checks.
 */
async function findPullMerge({ github, owner, repo, branch, base, branchSha, baseTip, nothingMerged }) {
  // The merge commit of one merged pull request, when it passes both checks.
  const checked = async (merged) => {
    const sha = merged.merge_commit_sha
    if (typeof sha !== 'string' || !COMMIT_PATTERN.test(sha)) {
      return null
    }
    if (!(await commitMergesBranch({ github, owner, repo, branch, ref: branchSha, sha }))) {
      return null
    }
    const label = `the merge commit of pull request #${merged.number}`
    if (!(await commitContainsBranch({ github, owner, repo, branch: label, ref: sha, sha: baseTip }))) {
      return null
    }

    return { sha, number: merged.number }
  }

  // The list is read page by page, and every pull request that fits is checked until one passes. A
  // release branch that is used again has more than one closed pull request into the base.
  const pages = github.paginate
    .iterator(github.rest.pulls.list, { owner, repo, state: 'closed', head: `${owner}:${branch}`, base, per_page: 100 })
    [Symbol.asyncIterator]()
  for (;;) {
    let page
    try {
      page = await pages.next()
    } catch (error) {
      // A token that may not list pull requests finds no merge commit, and the retry is refused
      // as it is without a pull request.
      if (error?.status === 403 || error?.status === 404) {
        return null
      }

      throw new Error(
        `Looking for the merged pull request of ${branch} into ${base} failed (HTTP ${error?.status}): ${githubAnswer(error)}. ${nothingMerged}`
      )
    }
    if (page.done) {
      return null
    }

    for (const found of page.value.data) {
      if (found.head.repo?.full_name !== `${owner}/${repo}` || found.merged_at == null || found.head.sha !== branchSha) {
        continue
      }
      const result = await checked(found)
      if (result !== null) {
        return result
      }
    }
  }
}

/**
 * Whether a ruleset requires a pull request for changes to a branch.
 *
 * The rules endpoint lists the rules that the rulesets apply to the branch, the same for every
 * token. It does not say whether the token's actor is on a bypass list. It does not list the
 * branch protection rules either.
 *
 * When the rules cannot be read, the caller decides. Without a pull request, the answer is no, and
 * the step goes on. If the branch does require a pull request, GitHub refuses the update that
 * would move it, and that update moves both branches or neither. With a pull request, the merge of
 * the pull request comes before the move of develop and cannot be taken back, so the step stops.
 *
 * @param {object}   options
 * @param {object}   options.github         The Octokit github-script supplies.
 * @param {string}   options.owner          The repository owner.
 * @param {string}   options.repo           The repository name.
 * @param {string}   options.branch         The branch: the base, or develop.
 * @param {Function} options.whenUnreadable Given the error of a failed read, the answer, or a throw.
 *
 * @returns {Promise<boolean>} True when a rule of type `pull_request` applies to the branch.
 */
async function branchRequiresPull({ github, owner, repo, branch, whenUnreadable = () => false }) {
  // The rules of the repository and of the organization both apply, so the list can run past one
  // page. It is read until a pull request rule turns up.
  try {
    const pages = github.paginate.iterator(github.rest.repos.getBranchRules, { owner, repo, branch, per_page: 100 })
    for await (const { data } of pages) {
      if (data.some((rule) => rule.type === 'pull_request')) {
        return true
      }
    }
  } catch (error) {
    return whenUnreadable(error)
  }

  return false
}

/**
 * What GitHub answered to a refused request, on one line, without the address of the
 * documentation that Octokit appends to the message, and without a closing period.
 *
 * Under a ruleset, the answer has several lines: "Repository rule violations found", a blank
 * line, then one line per rule that the request breaks. The lines are joined as sentences.
 *
 * @param {Error} error The Octokit error.
 *
 * @returns {string} The answer.
 */
function githubAnswer(error) {
  return String(error?.response?.data?.message ?? error?.message)
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\.+$/, ''))
    .filter((line) => line !== '')
    .join('. ')
}

/**
 * Merges the release's pull request with a merge commit, while the pull request is still at the
 * commit that was checked.
 *
 * GitHub applies the rules of the base to the pull request, so the approval and the required
 * checks decide. When GitHub refuses, the message says what is missing for the two answers known
 * today, and always carries GitHub's answer as it came, because GitHub can change its wording.
 *
 * A request that gets no usable answer may have been applied. The function then reads the pull
 * request again, and goes on when GitHub merged it. Either way, confirmPullMerge checks the merge
 * commit before the step goes on.
 *
 * @param {object} options
 * @param {object} options.github        The Octokit github-script supplies.
 * @param {object} options.core          The @actions/core toolkit.
 * @param {string} options.owner         The repository owner.
 * @param {string} options.repo          The repository name.
 * @param {object} options.pull          The pull request, as the API answered it.
 * @param {string} options.sha           The commit the pull request has to be at: GitHub refuses the
 *                                       merge when the release branch received a commit since.
 * @param {string} options.base          The base branch, for the message.
 * @param {string} options.nothingMerged The sentence that closes the error message.
 *
 * @throws {Error} When GitHub refuses the merge, or the request failed and the pull request is not
 *                 merged or cannot be read.
 *
 * @returns {Promise<string>} The merge commit, which the base now points at.
 */
async function mergePull({ github, core, owner, repo, pull, sha, base, nothingMerged }) {
  try {
    const { data } = await github.rest.pulls.merge({ owner, repo, pull_number: pull.number, merge_method: 'merge', sha })

    return data.sha
  } catch (error) {
    // A refusal has a status below 500. Anything else is a request that GitHub may have applied
    // before the answer was lost, so the pull request says what happened.
    if (!(error?.status < 500)) {
      const reason = failureReason(error)
      let now
      try {
        now = (await github.rest.pulls.get({ owner, repo, pull_number: pull.number })).data
      } catch {
        throw new Error(
          `The merge of pull request #${pull.number} failed (${reason}), and this step could not confirm whether GitHub ` +
            `merged the pull request. Check the pull request (${pull.html_url}) before running this step again.`
        )
      }

      if (now.merged) {
        core.warning(`The merge of pull request #${pull.number} failed (${reason}), but GitHub merged the pull request.`)

        return now.merge_commit_sha
      }

      // Someone may have closed the pull request meanwhile. The next run refuses a closed pull
      // request, so the message says to reopen it.
      if (now.state !== 'open') {
        throw new Error(
          `GitHub did not merge pull request #${pull.number} (${reason}). The pull request was closed without being merged ` +
            `(${pull.html_url}). ${nothingMerged} Reopen the pull request, then run this step again.`
        )
      }

      throw new Error(
        `GitHub did not merge pull request #${pull.number} (${reason}). The pull request is still open (${pull.html_url}). ` +
          `${nothingMerged} Run this step again.`
      )
    }

    const answer = githubAnswer(error)
    const answered = `GitHub answered (HTTP ${error?.status}): ${answer}.`

    if (/approving review/i.test(answer)) {
      throw new Error(
        `Pull request #${pull.number} is not approved on GitHub, and ${base} requires an approval. Approve the pull ` +
          `request on GitHub (${pull.html_url}), then run this step again. ${answered} ${nothingMerged}`
      )
    }

    if (/required status check/i.test(answer)) {
      // GitHub names the check when one required check has not passed. With more than one, it
      // counts them and names none, and the pull request is where they are listed.
      const [check] = answer.match(/Required status check "[^"]+"/i) ?? []
      if (check === undefined) {
        throw new Error(
          `Pull request #${pull.number} cannot be merged yet, because required checks have not passed. The pull request ` +
            `shows which ones (${pull.html_url}). Run this step again once they pass. ${answered} ${nothingMerged}`
        )
      }

      throw new Error(
        `Pull request #${pull.number} cannot be merged yet, because the required check ${check.slice(check.indexOf('"'))} ` +
          `has not passed. Run this step again once the check passes on the pull request (${pull.html_url}). ` +
          `${answered} ${nothingMerged}`
      )
    }

    throw new Error(
      `GitHub refused to merge pull request #${pull.number} (HTTP ${error?.status}): ${answer}. See the pull request ` +
        `(${pull.html_url}). ${nothingMerged}`
    )
  }
}

/**
 * Checks that the merge of the pull request is the release that the step checked and tried, before
 * the step writes develop or hands the commit on to the build.
 *
 * The merge endpoint merges into the base that the pull request has when the request arrives, and
 * its `sha` parameter only holds for that request. So three things can differ from what the step
 * read:
 *
 * - Someone changed the base of the pull request.
 * - Someone pushed to the release branch and merged the pull request after a request that got no
 *   answer.
 * - Someone reset the base, before or after the merge.
 *
 * The checks run after GitHub applied the merge, and the step cannot take that merge back. So the
 * checks stop the step before the next write and say what happened.
 *
 * The base may have received a commit since the trial merges. GitHub then merges on that commit.
 * So the first parent of the merge commit has to be the tip that the merges were tried on, or
 * descend from it. And the base has to contain the merge commit still, because develop receives it
 * and the release is built from it.
 *
 * @param {object}      options
 * @param {object}      options.github    The Octokit github-script supplies.
 * @param {string}      options.owner     The repository owner.
 * @param {string}      options.repo      The repository name.
 * @param {object}      options.pull      The pull request, as the step read it.
 * @param {string}      options.sha       The merge commit that GitHub answered with.
 * @param {string}      options.branch    The release branch.
 * @param {string}      options.branchSha The release branch's tip as it was read.
 * @param {string}      options.base      The base branch.
 * @param {string}      options.baseTip   The base's tip as it was read.
 * @param {string|null} options.develop   The develop branch, or null.
 *
 * @throws {Error} When the pull request was merged into another branch, the merge commit merged
 *                 another commit or was made on a base that does not contain `baseTip`, the base no
 *                 longer contains the merge commit, or a read fails.
 *
 * @returns {Promise<void>} Resolves when the merge commit is the release that was checked.
 */
async function confirmPullMerge({ github, owner, repo, pull, sha, branch, branchSha, base, baseTip, develop }) {
  const merged = `GitHub merged pull request #${pull.number} as ${shortSha(sha)}`
  const developState = develop === null ? '' : ` ${develop} was not changed.`
  const unconfirmed = (what, error) =>
    new Error(
      `${merged}, but ${what} failed (HTTP ${error?.status}): ${githubAnswer(error)}, so this step cannot confirm ` +
        `that it is the release it checked.${developState} Check the pull request (${pull.html_url}) before running this step again.`
    )

  let now
  try {
    now = (await github.rest.pulls.get({ owner, repo, pull_number: pull.number })).data
  } catch (error) {
    throw unconfirmed('reading the pull request again', error)
  }
  if (now.base?.ref !== base) {
    const into = now.base?.ref
    throw new Error(
      `GitHub merged pull request #${pull.number} into ${into}, not into ${base}. The base of the pull request was changed while ` +
        `this step was running. ${into} has the release as ${shortSha(sha)}, and ` +
        `${develop === null ? `${base} is as it was` : `${base} and ${develop} are as they were`}. Check ${into} and the pull ` +
        `request (${pull.html_url}) before you release.`
    )
  }

  let parents
  try {
    parents = (await github.rest.repos.getCommit({ owner, repo, ref: sha })).data.parents ?? []
  } catch (error) {
    throw unconfirmed('reading that merge again', error)
  }
  const baseHasIt = `${base} has that merge${develop === null ? '.' : `, and ${develop} was not changed.`}`

  const head = parents[1]?.sha
  if (head !== branchSha) {
    throw new Error(
      `${merged}, which merged ${head === undefined ? 'no second commit' : shortSha(head)}, not ${shortSha(branchSha)}, the ` +
        `commit that this step checked. ${branch} received a commit while this step was running, and the pull request was ` +
        `merged at that commit. ${baseHasIt} Check the pull request (${pull.html_url}), and finish the release by hand or ` +
        'release another version.'
    )
  }

  const madeOn = parents[0]?.sha
  let onTried = madeOn === baseTip
  if (!onTried && madeOn !== undefined) {
    try {
      const { data } = await github.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${baseTip}...${madeOn}` })
      onTried = data.status === 'ahead' || data.status === 'identical'
    } catch (error) {
      throw unconfirmed(`comparing ${shortSha(madeOn)}, the commit it was made on, with ${shortSha(baseTip)}`, error)
    }
  }
  if (!onTried) {
    throw new Error(
      `${merged} on ${madeOn === undefined ? 'a commit that GitHub does not name' : shortSha(madeOn)}, which does not contain ` +
        `${shortSha(baseTip)}, the commit of ${base} that the merges were tried on. ${base} was reset while this step was ` +
        `running. ${baseHasIt} Check ${base} and the pull request (${pull.html_url}), and finish the release by hand or release ` +
        'another version.'
    )
  }

  // The merge commit is what develop receives and what is built, so the base has to hold it still.
  let baseNow
  try {
    baseNow = (await github.rest.repos.getBranch({ owner, repo, branch: base })).data.commit.sha
  } catch (error) {
    throw unconfirmed(`reading ${base} again`, error)
  }
  let onBase = baseNow === sha
  if (!onBase) {
    try {
      const { data } = await github.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${sha}...${baseNow}` })
      onBase = data.status === 'ahead' || data.status === 'identical'
    } catch (error) {
      throw unconfirmed(`comparing ${base}, now at ${shortSha(baseNow)}, with it`, error)
    }
  }
  if (!onBase) {
    throw new Error(
      `${merged}, but ${base} is now at ${shortSha(baseNow)} and does not contain it. ${base} was reset after the ` +
        `merge.${developState} Check ${base} and the pull request (${pull.html_url}), and finish the release by hand or ` +
        'release another version.'
    )
  }
}

/**
 * Creates the temporary branch that a merge is made on. The temporary branch starts at the tip of
 * the branch that the merge is for.
 *
 * The merge endpoint has no dry run: it writes the merge commit to the branch that it is given. If
 * the action gave it the base and then develop, the base would hold its merge before the merge
 * into develop was tried.
 *
 * @param {object} options
 * @param {object} options.github        The Octokit github-script supplies.
 * @param {string} options.owner         The repository owner.
 * @param {string} options.repo          The repository name.
 * @param {string} options.name          The temporary branch to create.
 * @param {string} options.sha           The commit to create it at.
 * @param {string} options.nothingMerged The sentence that closes the error message. It says that
 *                                       the base and develop were not written.
 *
 * @throws {Error} When GitHub refuses to create the branch.
 *
 * @returns {Promise<void>} Resolves once the branch exists.
 */
async function createTempBranch({ github, owner, repo, name, sha, nothingMerged }) {
  try {
    await github.rest.git.createRef({ owner, repo, ref: `refs/heads/${name}`, sha })
  } catch (error) {
    const whatFailed = `Creating the temporary branch ${name} failed (HTTP ${error?.status}): ${error?.message}.`

    // GitHub answers "Reference already exists" when a branch of that name exists. The token and
    // the rules are not the cause, so that message does not mention them.
    //
    // The name carries the run id and the attempt, so the branch is not left from an earlier run.
    // Another step of this attempt created it, or a person or another workflow did. The next run
    // uses another name. The message does not say to delete the branch, because another step may
    // still be using it.
    //
    // GitHub answers "Reference update failed" both when a rule restricts who creates branches and
    // when the repository has a branch named release-merge. The message for any other answer gives
    // these two causes.
    if (error?.status === 422 && /already exists/i.test(String(error?.message))) {
      throw new Error(
        `${whatFailed} A branch of that name already exists, and this step did not create it. Run this step ` +
          `again: the next run uses another name. ${nothingMerged}`
      )
    }

    throw new Error(
      `${whatFailed} Each merge is tried on a temporary branch first, so the token and the repository's rules have ` +
        `to allow creating and deleting it, and the repository cannot have a branch named release-merge. ${nothingMerged}`
    )
  }
}

/**
 * Deletes the temporary branches that the run created, whether the run passed or failed.
 *
 * If a temporary branch cannot be deleted, the step warns and goes on. By then the release is
 * merged, or the run has already failed with its own message. Nothing reads a temporary branch.
 *
 * @param {object}   options
 * @param {object}   options.github The Octokit github-script supplies.
 * @param {object}   options.core   The @actions/core toolkit.
 * @param {string}   options.owner  The repository owner.
 * @param {string}   options.repo   The repository name.
 * @param {string[]} options.names  The temporary branches that were created.
 *
 * @returns {Promise<void>} Resolves once every deletion was tried.
 */
async function deleteTempBranches({ github, core, owner, repo, names }) {
  for (const name of names) {
    try {
      await github.rest.git.deleteRef({ owner, repo, ref: `heads/${name}` })
    } catch (error) {
      core.warning(
        `The temporary branch ${name} could not be deleted (HTTP ${error?.status}): ${error?.message}. ` +
          'Delete it by hand; nothing reads it.'
      )
    }
  }
}

/**
 * A commit hash as a message shows it: its first seven characters.
 *
 * @param {string} sha The commit hash.
 *
 * @returns {string} The short hash.
 */
function shortSha(sha) {
  return sha.slice(0, 7)
}

/**
 * Makes one merge commit, on a temporary branch that starts at the tip of `into`, the branch that
 * the merge is for. This function does not write `into`: moveBranches moves it to the merge commit
 * once every merge is made.
 *
 * GitHub makes the merge commit under the token's identity and signs it. On a conflict, the
 * function prints the MERGE_CONFLICT marker on a line of its own, where the release dashboard looks
 * for it, and throws.
 *
 * runMerge checks first whether `tip` already holds `head`, and makes no temporary branch when it
 * does. So this function is only called when `tip` does not hold `head`.
 *
 * The endpoint takes the temporary branch by name, so the merge is made on whatever commit that
 * branch points at. The function checks that this commit is `tip`, and throws when it is not. It
 * also throws when the endpoint answers 204, which says that the temporary branch already holds
 * `head`: `tip` does not, so the branch is no longer at `tip`.
 *
 * @param {object} options
 * @param {object} options.github        The Octokit github-script supplies.
 * @param {object} options.core          The @actions/core toolkit.
 * @param {string} options.owner         The repository owner.
 * @param {string} options.repo          The repository name.
 * @param {string} options.into          The branch the merge is for, e.g. `main`.
 * @param {string} options.tempBranch    The temporary branch that the merge is made on. It starts
 *                                       at `tip`.
 * @param {string} options.tip           The commit that `into` pointed at when it was read.
 * @param {string} options.head          What is merged: a commit hash.
 * @param {string} options.message       The merge commit message.
 * @param {string} options.label         How to name `head` in the log, e.g. `release/M26.test`.
 * @param {string} options.howToResolve  The sentences that tell a person how to resolve a
 *                                       conflict by hand. They are the same for either merge.
 * @param {string} options.nothingMerged The sentence that closes a failure message. It says that
 *                                       the base and develop were not written. After the merge of
 *                                       a pull request, it says that the base has the release.
 *
 * @throws {Error} When the merge conflicts, GitHub refuses it, or it was not made on `tip`.
 *
 * @returns {Promise<string>} The merge commit, which `into` should point at.
 */
async function mergeInto({ github, core, owner, repo, into, tempBranch, tip, head, message, label, howToResolve, nothingMerged }) {
  let response
  try {
    response = await github.rest.repos.merge({ owner, repo, base: tempBranch, head, commit_message: message })
  } catch (error) {
    if (isConflict(error)) {
      // core.info prints a plain line: the marker has to open an output line to count, see the README.
      core.setOutput('conflict', into)
      core.info(`MERGE_CONFLICT: merging ${label} into ${into} conflicted. ${howToResolve} ${nothingMerged}`)
      throw new Error(`Merging ${label} into ${into} stopped on a conflict. ${howToResolve} ${nothingMerged}`)
    }

    throw new Error(`Merging ${label} into ${into} failed (HTTP ${error?.status}): ${error?.message}. ${nothingMerged}`)
  }

  // Anyone who can push to the repository can push to the temporary branch before the merge. The
  // two checks below fail the step when the merge was not made on `tip`.
  //
  // A 204 says that the temporary branch already holds `head`. `tip` does not, so someone else
  // put `head` on the temporary branch. Read as nothing to merge, the 204 would leave `into` out
  // of the update at the end while the other branch moves.
  if (response.status === 204) {
    throw new Error(
      `GitHub answered that the temporary branch ${tempBranch} already has ${label}, but ${into} did not have it at ` +
        `${shortSha(tip)}, the commit that ${into} was read at: the temporary branch received a commit after this step ` +
        `created it. ${nothingMerged} Run this step again.`
    )
  }

  // The first parent of the merge commit is the commit that the merge was made on. When it is
  // someone else's commit, the merge commit still descends from `tip`, so the update at the end,
  // which only checks that `into` is still at `tip`, would move `into` to it and carry their
  // commit along.
  const madeOn = response.data.parents?.[0]?.sha
  if (madeOn === undefined) {
    throw new Error(
      `GitHub's answer to the merge of ${label} into ${into} does not name the commit that the merge was made on, ` +
        `so this step cannot confirm that it was made on ${shortSha(tip)}, the commit that ${into} was read at. ` +
        `${nothingMerged} Run this step again.`
    )
  }
  if (madeOn !== tip) {
    throw new Error(
      `The merge of ${label} into ${into} was made on ${shortSha(madeOn)}, not on ${shortSha(tip)}, the commit that ` +
        `${into} was read at: the temporary branch ${tempBranch} received a commit after this step created it. ` +
        `${nothingMerged} Run this step again.`
    )
  }

  return response.data.sha
}

/**
 * The mutation that moves several branches at once: GitHub applies every update or none.
 *
 * The REST API moves one ref per request. With two requests, GitHub could move the base and then
 * refuse develop, which is the state that the temporary branches exist to avoid.
 */
const UPDATE_REFS = `mutation ($input: UpdateRefsInput!) {
  updateRefs(input: $input) {
    clientMutationId
  }
}`

/**
 * What GitHub answered to a failed update, on one line.
 *
 * When GitHub refuses the update, it answers with GraphQL errors, and Octokit joins them with a
 * line break before each one. When the request gets no usable answer, the error has a status and a
 * message instead.
 *
 * @param {Error} error The Octokit error.
 *
 * @returns {string} The answer.
 */
function failureReason(error) {
  if (Array.isArray(error?.errors)) {
    return error.errors.map(({ message }) => String(message).replace(/\.+$/, '')).join('; ')
  }

  return `HTTP ${error?.status}: ${error?.message}`
}

/**
 * After a failed update, reads the tip of each branch and whether the branch holds its merge
 * commit.
 *
 * GitHub's answer does not say what happened. For a branch that moved, GitHub answers "Something
 * went wrong", the same text as for a failure on its own side. And GitHub may have applied a
 * request that got no answer.
 *
 * If the tip is neither the commit that the merge was made on nor the merge commit, the function
 * compares the tip with the merge commit. If the tip descends from the merge commit, GitHub applied
 * the update and the branch received a commit afterwards. Without this comparison, the message
 * would say that nothing was merged, for a branch that holds the release.
 *
 * @param {object}   options
 * @param {object}   options.github The Octokit github-script supplies.
 * @param {string}   options.owner  The repository owner.
 * @param {string}   options.repo   The repository name.
 * @param {object[]} options.moves  `{branch, from, to}` per branch.
 *
 * @returns {Promise<object[]>} Each move, with two more fields. `currentTip` is the branch's tip,
 *          or null if the tip could not be read. `hasMergeCommit` says whether `currentTip` is the
 *          merge commit or descends from it, and is null if that could not be checked.
 */
async function readBranchStates({ github, owner, repo, moves }) {
  const states = []
  for (const move of moves) {
    let currentTip = null
    let hasMergeCommit = null
    try {
      currentTip = (await github.rest.repos.getBranch({ owner, repo, branch: move.branch })).data.commit.sha
      hasMergeCommit =
        currentTip === move.to ||
        (currentTip !== move.from &&
          (await commitContainsBranch({ github, owner, repo, branch: move.branch, ref: move.to, sha: currentTip })))
    } catch {
      // The values stay null, and the message says what could not be read or compared.
    }
    states.push({ ...move, currentTip, hasMergeCommit })
  }

  return states
}

/**
 * Moves the base and develop to their merge commits in one update, so the remote never holds one
 * merge without the other.
 *
 * The update moves each branch from the tip that its merge was made on. If a branch is no longer
 * at that tip, GitHub refuses the update and moves no branch. The merge commit descends from the
 * tip, so the move is a fast-forward and never needs to be forced.
 *
 * When the update fails, the function reads the branches again, and the message says what they
 * hold. The message states only what was checked, because each case needs a different action from
 * the reader.
 *
 * @param {object}   options
 * @param {object}   options.github        The Octokit github-script supplies.
 * @param {object}   options.core          The @actions/core toolkit.
 * @param {string}   options.owner         The repository owner.
 * @param {string}   options.repo          The repository name.
 * @param {object[]} options.moves         `{branch, from, to}` per branch. `from` is the tip that
 *                                         the branch was read at, and `to` is the merge commit made
 *                                         on that tip.
 * @param {string}   options.nothingMerged The sentence that closes a message when the base and
 *                                         develop were not written.
 * @param {string}   options.unchanged     The short form of that sentence. After the merge of a
 *                                         pull request, both say what the base holds instead.
 * @param {string}   options.baseState     What the base holds after the merge of a pull request.
 *                                         It goes into the message that otherwise only names the
 *                                         branches of the update.
 * @param {Function} options.whenPullRequired Given GitHub's answer, what to do when that answer
 *                                         names a pull request. A branch then only takes changes
 *                                         through a pull request, under a rule that the action did
 *                                         not find in the rulesets.
 *
 * @throws {Error} When the repository cannot be read, a branch received a commit while the merges
 *                 were being made, GitHub does not move the branches, or the update failed and what
 *                 the branches hold cannot be confirmed.
 *
 * @returns {Promise<void>} Resolves once the branches are moved. That includes a request that
 *          failed while the branches hold their merge commits.
 */
async function moveBranches({
  github,
  core,
  owner,
  repo,
  moves,
  nothingMerged,
  unchanged = 'Nothing was merged.',
  baseState = '',
  whenPullRequired = null,
}) {
  let repositoryId
  try {
    repositoryId = (await github.rest.repos.get({ owner, repo })).data.node_id
  } catch (error) {
    throw new Error(`Reading ${owner}/${repo} failed (HTTP ${error?.status}): ${error?.message}. ${nothingMerged}`)
  }

  const refUpdates = moves.map(({ branch, from, to }) => ({ name: `refs/heads/${branch}`, beforeOid: from, afterOid: to }))
  let reason
  try {
    await github.graphql(UPDATE_REFS, { input: { repositoryId, refUpdates } })

    return
  } catch (error) {
    reason = failureReason(error)
  }

  const names = moves.map(({ branch }) => branch)
  const plural = names.length > 1
  const branchList = names.join(' and ')
  const branchListTogether = plural ? `${branchList} together` : branchList
  const states = await readBranchStates({ github, owner, repo, moves })

  // The request failed, and GitHub applied the update: the connection was lost after that. A
  // branch that received a commit after the update still holds its merge commit.
  if (states.every(({ hasMergeCommit }) => hasMergeCommit === true)) {
    core.warning(
      `Moving ${branchListTogether} failed (${reason}), but the update was applied: ` +
        `${branchList} ${plural ? 'hold their merge commits' : 'holds its merge commit'}.`
    )

    return
  }

  // At least one branch could not be read or compared, or one branch holds its merge commit and
  // the other does not.
  if (states.some(({ hasMergeCommit }) => hasMergeCommit !== false)) {
    const descriptions = states.map(({ branch, currentTip, hasMergeCommit }) => {
      if (currentTip === null) {
        return `${branch} could not be read`
      }
      if (hasMergeCommit === null) {
        return `${branch} is at ${shortSha(currentTip)}, which could not be compared with its merge commit`
      }

      return hasMergeCommit ? `${branch} holds its merge commit` : `${branch} is at ${shortSha(currentTip)}`
    })

    throw new Error(
      `Moving ${branchListTogether} failed (${reason}), and what the branches hold now could not be confirmed: ` +
        `${descriptions.join(', ')}. ${baseState === '' ? '' : `${baseState} `}Check them before running this step again.`
    )
  }

  // From here on, no branch holds its merge commit. The comparison checked that; it is not
  // inferred from a tip that changed.
  const moved = states.filter(({ currentTip, from }) => currentTip !== from)
  if (moved.length > 0) {
    const movedList = moved
      .map(({ branch, from, currentTip }) => `${branch} (at ${shortSha(currentTip)}, the merge was made on ${shortSha(from)})`)
      .join(' and ')

    throw new Error(
      `${movedList} received a commit while the merges were being made, so GitHub moved ` +
        `${plural ? 'neither branch' : 'nothing'} (${reason}). ${unchanged} Run this step again.`
    )
  }

  if (whenPullRequired !== null && /pull request/i.test(reason)) {
    throw new Error(`GitHub did not move ${branchListTogether}: ${reason}. ${nothingMerged} ${whenPullRequired(reason)}`)
  }

  throw new Error(
    `GitHub did not move ${branchListTogether}: ${reason}. ${nothingMerged} No commit reached ` +
      `${plural ? 'them' : 'it'} while the merges were being made: when the answer names a rule or a ` +
      'permission, change that before running this step again.'
  )
}

/**
 * Checks the inputs and the version, then merges the release branch into the base branch and the
 * base branch back into develop. The version has to be the one the release branch holds in every
 * file its .puprc lists, so the tag matches the code.
 *
 * The base branch, not the release branch, is merged into develop: develop then descends from the
 * base, and consecutive releases bring one version bump each instead of divergent copies of the same
 * lines. The API always makes a merge commit, never a fast-forward, so each release is one merge
 * commit in the history. A repository without a develop branch leaves `develop-branch` empty, and
 * only the first merge is made.
 *
 * Without a pull request, the action writes the two merges together or not at all. It makes each
 * merge on a temporary branch. Once both merge commits exist, it moves the base and develop to
 * them in one update. If the merges were written one after the other, a conflict on develop would
 * leave the release on the base with no tag and no build. A hotfix branch cut from the base would
 * then ship that code.
 *
 * With an open pull request from the release branch into the base, the base receives the release
 * through the merge of that pull request, and GitHub applies the rules of the base to it. The
 * merge of a pull request and the move of develop are two writes. Both merges are tried on the
 * temporary branches first, so a conflict in that trial stops the run before any branch changes.
 * The merge into develop is made again after the pull request is merged, on its merge commit. If
 * the base received a commit in between, that merge can still conflict, and the base then has the
 * release. Whatever makes the second write fail, the next run finds the release on the base and
 * merges only into develop. When another commit reached the base before that run,
 * develop receives the merge commit of the pull request, which findPullMerge finds and checks.
 *
 * The `pr` input names the pull request, for a run that is not started on the release branch.
 * Without it, the action looks for the open pull request of the release branch.
 *
 * Nothing is read from or written to a checkout: the caller checks out `base-sha` afterwards for
 * the steps that build the release from it.
 *
 * @param {object} options
 * @param {object} options.github The Octokit github-script supplies, built from the token.
 * @param {object} options.core   The @actions/core toolkit, for the log, the outputs and the summary.
 * @param {object} options.env    The environment the action manifest put its inputs in.
 *
 * @throws {Error} When an input is wrong, a branch is missing, the tag exists without a release, a
 *                 merge conflicts, a branch moved while the merges were made, the base requires a
 *                 pull request and the release has none, GitHub refuses to merge the pull request,
 *                 or a read or a write fails.
 *
 * @returns {Promise<void>} Resolves once both branches hold their merge and the outputs are set,
 *          `already-published` among them: `yes` when the version's release already existed when the step started.
 */
async function runMerge({ github, core, env }) {
  const branch = validateBranch(env.INPUT_BRANCH, 'branch')
  const version = validateVersion(env.INPUT_VERSION)
  const base = validateBranch(env.INPUT_BASE_BRANCH, 'base-branch')
  const develop = validateBranch(env.INPUT_DEVELOP_BRANCH, 'develop-branch', { optional: true })
  const head = readHead(env.INPUT_HEAD)
  const pullNumber = readPullNumber(env.INPUT_PR)
  const { owner, repo } = readRepository(env, 'Nothing was merged.')

  if (develop !== null && base === develop) {
    throw new Error(`base-branch and develop-branch are both '${base}'; they have to be two branches. Nothing was merged.`)
  }
  if (branch === base || branch === develop) {
    throw new Error(`branch '${branch}' is also the ${branch === base ? 'base' : 'develop'} branch. Nothing was merged.`)
  }

  const { tagged, tagSha, releaseUrl } = await runPreflight({ github, owner, repo, version })

  // The release branch's tip is read once and that commit is what the version files are read at,
  // what the tag is compared against and what is merged. Read by name at each step, a commit pushed
  // to the branch between the version check and the merge would reach the base unchecked; a tag
  // named like the branch could also change what a read by name returns.
  //
  // With the `pr` input, that commit is the pull request's, and the release branch is never read
  // by name, because on a retry after the merge the repository may have deleted the branch.
  let pull = pullNumber === null ? null : await readPull({ github, owner, repo, number: pullNumber, branch, base })
  const branchSha = pull === null ? await readBranchTip({ github, owner, repo, branch }) : pull.head.sha
  if (head !== null && head !== branchSha && pull !== null) {
    // In a run started on the base branch, `github.sha` is the base's commit and never the pull
    // request's, so the message does not say that the release branch moved.
    throw new Error(
      `Pull request #${pull.number} is at ${shortSha(branchSha)}, not at ${shortSha(head)}, the commit that head names. ` +
        'In a run started on the base branch, github.sha is a commit of the base. Leave head empty there, or pass the ' +
        'commit of the pull request that was reviewed. Nothing was merged.'
    )
  }
  if (head !== null && head !== branchSha) {
    throw new Error(
      `${branch} is at ${branchSha}, not at ${head}, the commit this run was started on: the branch ` +
        'moved after the run started, so its tip is not the commit that was built and reviewed. Start ' +
        'the deploy again on the branch as it is now. Nothing was merged.'
    )
  }

  // The tips of the base and develop are read once as well. Each merge is made on the tip that
  // was read, and the update moves the branch from that tip to the merge commit, or does not move it.
  const baseTip = await readBranchTip({ github, owner, repo, branch: base })
  const developTip = develop === null ? null : await readBranchTip({ github, owner, repo, branch: develop })

  await assertBranchHoldsVersion({ github, owner, repo, branch, ref: branchSha, version })

  // A tag with a published release is a retry only when that release came from this branch: its
  // commit then contains the branch, and the merges below find nothing to do. A tag that does not
  // contain the branch is an earlier release of the same version, which the branch was never bumped
  // past; merging it would put a second set of changes under a version that is already out.
  if (tagged) {
    if (!(await commitContainsBranch({ github, owner, repo, branch, ref: branchSha, sha: tagSha }))) {
      throw new Error(
        `The tag ${version} already exists and does not contain ${branch}: ${version} was released ` +
          `from another commit, and the branch was never bumped past it. Give the release a new ` +
          'version and prepare the branch again. Nothing was merged.'
      )
    }
    core.info(`${version} is already published (${releaseUrl}) from ${branch}: nothing to publish again.`)
  }

  // Until the base or develop is written, the action writes only the temporary branches. Their
  // names carry the run id and the attempt, so two runs never share a temporary branch. From here
  // on, a failure message closes with this sentence when the base and develop are where they were.
  const nothingMerged = `Nothing was merged: ${develop === null ? `${base} is as it was` : `${base} and ${develop} are as they were`}.`

  // If the base already holds the release, there is nothing to merge into it. That happens on a
  // retry after a late failure, and after someone merged the pull request by hand. The step then
  // looks for no open pull request.
  const baseHolds = await commitContainsBranch({ github, owner, repo, branch, ref: branchSha, sha: baseTip })
  if (pull !== null && pull.merged && !baseHolds) {
    throw new Error(
      `Pull request #${pull.number} is merged, but ${base} is at ${shortSha(baseTip)} and does not contain its commit ` +
        `${shortSha(branchSha)}. The pull request was squashed or rebased, or ${base} was reset since. This step only goes ` +
        `on from a merge commit, so finish the release by hand or release another version. ${nothingMerged}`
    )
  }

  // Whether the release has a pull request decides how the base receives it. The rules of the base
  // do not decide it, because the older branch protection is not in the rules endpoint, and a
  // repository without a rule can review its release on a pull request too.
  let pullsRefused = null
  if (!baseHolds && pullNumber === null) {
    const found = await findOpenPull({ github, core, owner, repo, branch, base, nothingMerged })
    pull = found.pull
    pullsRefused = found.refused

    if (pull !== null && pull.head.sha !== branchSha) {
      throw new Error(
        `Pull request #${pull.number} (${pull.html_url}) is at ${shortSha(pull.head.sha)}, not at ${shortSha(branchSha)}, ` +
          `the commit that ${branch} was read at. The branch received a commit while this step was running. Start the ` +
          `deploy again on the branch as it is now. ${nothingMerged}`
      )
    }

    // Without a pull request, a base that requires one refuses the update at the end. So the step
    // stops here and says what to do, before it creates a temporary branch.
    if (pull === null && (await branchRequiresPull({ github, owner, repo, branch: base }))) {
      if (pullsRefused !== null) {
        throw new Error(
          `${base} only takes changes through a pull request, and this step could not list the pull requests of ` +
            `${owner}/${repo} (HTTP ${pullsRefused}). Give the job \`pull-requests: read\`, then run this step again. ` +
            `On that run, this step merges the pull request of ${branch}. ${nothingMerged}`
        )
      }

      throw new Error(
        `${base} only takes changes through a pull request, and ${branch} has no open pull request into ${base}. ` +
          `Open that pull request and have it approved, then run this step again. On that run, this step merges the pull ` +
            `request. ${nothingMerged}`
      )
    }
  }

  // The pull request to merge, when the base does not hold the release yet.
  const openPull = pull !== null && !pull.merged && !baseHolds ? pull : null

  if (openPull !== null) {
    // GitHub answers the merge of a draft with a refusal. The step says so before it creates a
    // temporary branch.
    if (openPull.draft) {
      throw new Error(
        `Pull request #${openPull.number} is a draft, and GitHub does not merge a draft. Mark the pull request as ready ` +
          `for review (${openPull.html_url}), then run this step again. ${nothingMerged}`
      )
    }

    // The merge of the pull request cannot be taken back. If develop refused its merge after
    // that, every run would leave the release on the base and fail. So a develop that requires a
    // pull request stops the step here, and so do rules that cannot be read.
    const developRulesUnread = (error) => {
      throw new Error(
        `Reading the rules of ${develop} failed (HTTP ${error?.status}): ${githubAnswer(error)}. The merge of pull request ` +
          `#${openPull.number} cannot be taken back, and the step merges ${base} into ${develop} after it. So the step does not ` +
          `merge the pull request while it cannot tell whether ${develop} only takes changes through a pull request. ` +
          `${nothingMerged} Run this step again.`
      )
    }
    if (
      develop !== null &&
      (await branchRequiresPull({ github, owner, repo, branch: develop, whenUnreadable: developRulesUnread }))
    ) {
      throw new Error(
        `${develop} only takes changes through a pull request, so this step cannot merge ${base} back into ${develop}. ` +
          `Pass \`develop-branch: ''\` to this action, and bring the release into ${develop} with a pull request from ` +
          `${base} after the release. ${nothingMerged}`
      )
    }
  }

  // Without a pull request, a conflict is resolved the way a release is merged by hand: the release
  // branch into the base, then the base into develop. The instruction is the same for a conflict in
  // either merge, and for a hotfix cut from the base as for a release cut from develop. The next
  // run then finds each branch holding what would be merged into it.
  //
  // The merge by hand marks the pull request of the release branch as merged. A repository with
  // "Automatically delete head branches" on then deletes the release branch, and a run started on
  // that branch has nothing to start on. So the instruction says to restore the branch first.
  const restore =
    `If GitHub then deletes ${branch}, because its pull request is marked as merged, restore the branch ` +
    'on the pull request.'
  const howToResolve =
    develop === null
      ? `Merge ${branch} into ${base} by hand, resolve the conflict and push. ${restore} Then run this step ` +
        'again: it finds the merge done and goes on with the release.'
      : `Merge ${branch} into ${base} by hand, then ${base} into ${develop}, resolve the conflict and push ` +
        `both branches. ${restore} Then run this step again: it finds the merges done and goes on with the release.`
  // With a pull request, the base may only take the release through it, so a conflict with the
  // base is resolved on the release branch, as on any pull request. A conflict with develop is
  // resolved on develop alone. The trial merge brings the base and the release branch into
  // develop, and the conflict can come from either one. So both are merged into develop by hand.
  // Develop then holds every line that the trial merge brings, and the merge into it is clean.
  const howToResolveOnPull = (into) =>
    into === base
      ? `Merge ${base} into ${branch}, resolve the conflict and push ${branch}, so pull request #${openPull.number} ` +
        `(${openPull.html_url}) can be merged. Then start the deploy again${pullNumber === null ? ` on ${branch}` : ''}.`
      : `Merge ${base} into ${develop} by hand, then ${branch} into ${develop}, resolve the conflict and push ${develop}. ` +
        'Then run this step again.'
  // What to do when GitHub refuses the update because a branch only takes pull requests, under a
  // rule that the step did not find in the rulesets. GitHub's answer names the branch.
  const whenPullRequired = (reason) => {
    if (develop !== null && reason.includes(`refs/heads/${develop}'`)) {
      return (
        `${develop} only takes changes through a pull request. Pass \`develop-branch: ''\` to this action, and bring ` +
        `the release into ${develop} with a pull request from ${base}.`
      )
    }
    if (pullsRefused !== null) {
      return (
        `This step could not list the pull requests of ${owner}/${repo} (HTTP ${pullsRefused}), so it does not know ` +
        `whether ${branch} has one. Give the job \`pull-requests: read\`, make sure ${branch} has an approved pull ` +
        `request into ${base}, then run this step again.`
      )
    }

    return (
      `Open a pull request from ${branch} into ${base} and have it approved, then run this step again. ` +
      'On that run, this step merges the pull request.'
    )
  }
  const tempPrefix = `release-merge/${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`
  const tempBranches = []
  const mergeOnTempBranch = async ({
    into,
    tip,
    head,
    message,
    label,
    holds = null,
    tempBranch = `${tempPrefix}/${into}`,
    resolve = openPull === null ? howToResolve : howToResolveOnPull(into),
    closing = nothingMerged,
  }) => {
    // If the tip already holds the head, there is nothing to merge. A retry after a late failure
    // finds that for the base and for develop. The action checks this before it creates the
    // temporary branch, so that retry writes nothing. `holds` is the answer when the caller knows
    // it: the base was asked already, and no branch holds a head that this run has just made.
    if (holds ?? (await commitContainsBranch({ github, owner, repo, branch: label, ref: head, sha: tip }))) {
      core.info(`${into} already has ${label}: nothing to merge.`)

      return { merged: false, sha: tip }
    }

    await createTempBranch({ github, owner, repo, name: tempBranch, sha: tip, nothingMerged: closing })
    tempBranches.push(tempBranch)

    const sha = await mergeInto({
      github,
      core,
      owner,
      repo,
      into,
      tempBranch,
      tip,
      head,
      message,
      label,
      howToResolve: resolve,
      nothingMerged: closing,
    })

    return { merged: true, sha }
  }
  const developMessage = `Merge ${base} back into ${develop} (${branch})`
  // The merge commit that the merged pull request of the `pr` input records, when its second parent
  // is the release branch's tip; null otherwise.
  const recordedPullMerge = async () => {
    const sha = pull.merge_commit_sha
    if (typeof sha !== 'string' || !COMMIT_PATTERN.test(sha)) {
      return null
    }

    return (await commitMergesBranch({ github, owner, repo, branch, ref: branchSha, sha })) ? sha : null
  }

  let mergedBase
  let mergedDevelop = null
  let baseSha
  try {
    const baseMerge = await mergeOnTempBranch({
      into: base,
      tip: baseTip,
      head: branchSha,
      message: mergeMessage(branch, base),
      label: branch,
      holds: baseHolds,
    })
    mergedBase = baseMerge.merged
    // The merge takes a version line from the base when the base changed it after the branch was
    // prepared and the branch did not. That commit is what the release is built from without a pull
    // request. With a pull request, GitHub makes the same merge when the base has not moved since.
    if (mergedBase) {
      await assertCommitHoldsVersion({
        github,
        owner,
        repo,
        ref: baseMerge.sha,
        version,
        subject: `The merge of ${branch} into ${base}`,
        where: `in the merge of ${branch} into ${base}`,
        advice: () =>
          `. ${base} changed the version after ${branch} was prepared, and the merge takes its value. Merge ${base} into ` +
          `${branch}, prepare the version ${version} again, then start the deploy again.`,
        closing: nothingMerged,
      })
    }

    // base-sha is the commit the release is published at and built from. A merge that was made is
    // that merge commit, which holds the version the branch was just checked for. A retry that found
    // the merge done gets the base's tip, and that tip is only this release while nothing has been
    // merged or pushed since: a publish that failed after the deploy, then another release, then a
    // retry would build the later release's code and publish it under this version, since the
    // caller's deploy and publish each skip what they find done. So when the version is already
    // published, the retry builds the commit the tag was made from, what was published, and the base
    // moving on changes nothing. When it is not, the retry builds the commit that merged the branch:
    //
    // - The merge commit that the pull request of the `pr` input records, when its second parent is
    //   the release branch's tip. It is the record of the release's merge, so the base has to
    //   contain it. A base that does not was reset or rewritten, and its tip can carry other
    //   changes, even when that tip merged the same commit again. A pull request merged by hand can
    //   record another kind of commit, and then the rules below apply.
    // - The base's tip, when it is that merge commit.
    // - The base's tip, when the base was fast-forwarded to the release branch. A merge by hand
    //   leaves that when the branch already contains the base, as a hotfix cut from the base does,
    //   and a release cut from a develop that the base was merged back into. That tip holds nothing
    //   but the release.
    // - The merge commit of the release's merged pull request, when the base has moved on since and
    //   the run has no `pr` input. findPullMerge checks that it merged the branch and that the base
    //   contains it. Develop then receives that commit, not the base's tip.
    //
    // Any other tip is refused.
    baseSha = baseMerge.sha
    const recorded = !mergedBase && !tagged && pull !== null && pull.merged ? await recordedPullMerge() : null
    if (!mergedBase) {
      if (tagged) {
        baseSha = tagSha
        core.info(`${version} builds at ${tagSha}, the commit it was published from.`)
      } else if (recorded !== null) {
        const label = `the merge commit of pull request #${pull.number}`
        const contained =
          recorded === baseTip || (await commitContainsBranch({ github, owner, repo, branch: label, ref: recorded, sha: baseTip }))
        if (!contained) {
          throw new Error(
            `Pull request #${pull.number} merged ${branch} as ${shortSha(recorded)}, and ${base} is at ${shortSha(baseTip)} ` +
              `and does not contain that commit. ${base} was reset or rewritten since. This step only goes on from the pull ` +
              `request's merge commit, so finish the release by hand or release another version. ${nothingMerged}`
          )
        }

        baseSha = recorded
        if (recorded !== baseTip) {
          core.info(
            `${base} has moved on since pull request #${pull.number} was merged. ${version} builds at ${recorded}, ` +
              `the commit that merged ${branch} into ${base}.`
          )
        }
      } else if (
        baseTip !== branchSha &&
        !(await commitMergesBranch({ github, owner, repo, branch, ref: branchSha, sha: baseTip }))
      ) {
        // With the `pr` input, the merge commit of that pull request was checked above, and there is
        // no other commit to look for.
        const pullMerge =
          pull === null ? await findPullMerge({ github, owner, repo, branch, base, branchSha, baseTip, nothingMerged }) : null
        if (pullMerge === null) {
          throw new Error(
            `${base} already had ${branch} and has moved on since: its tip ${baseTip} is not the commit that merged ` +
              `${branch}, so a build from it would publish other changes under ${version}. There is nothing left ` +
              `to merge for ${version}; finish it by hand at the commit that merged ${branch} into ${base}, or ` +
              `release another version. ${nothingMerged}`
          )
        }

        baseSha = pullMerge.sha
        core.info(
          `${base} has moved on since pull request #${pullMerge.number} was merged. ${version} builds at ${pullMerge.sha}, ` +
            `the commit that merged ${branch} into ${base}.`
        )
      }

      // The commit that the retry builds took its version lines from the merge. The release
      // branch's own tip, after a fast-forward, was checked above.
      if (!tagged && baseSha !== branchSha) {
        await assertCommitHoldsVersion({
          github,
          owner,
          repo,
          ref: baseSha,
          version,
          subject: `${shortSha(baseSha)}, the commit that merged ${branch} into ${base},`,
          where: `at ${shortSha(baseSha)}`,
          advice: (found) =>
            `. A build from it would publish ${found} under ${version}. Finish the release by hand, or release another version.`,
          closing: nothingMerged,
        })
      }
    }

    if (develop === null) {
      core.info(`develop-branch is empty: ${base} is not merged back into a develop branch.`)
    }

    if (openPull === null) {
      const moves = mergedBase ? [{ branch: base, from: baseTip, to: baseSha }] : []

      // The second merge takes that commit, not the base's name, so develop receives exactly what is
      // being released even if the base moves on.
      if (develop !== null) {
        const developMerge = await mergeOnTempBranch({
          into: develop,
          tip: developTip,
          head: baseSha,
          message: developMessage,
          label: base,
          holds: mergedBase ? false : null,
        })
        mergedDevelop = developMerge.merged
        if (mergedDevelop) {
          moves.push({ branch: develop, from: developTip, to: developMerge.sha })
        }
      }

      // Every merge commit exists, so the branches move to them now, in one update. A branch that
      // already held its merge is not part of the update.
      if (moves.length > 0) {
        await moveBranches({
          github,
          core,
          owner,
          repo,
          moves,
          nothingMerged,
          whenPullRequired,
        })
      }
    } else {
      // The merge into develop is tried before the pull request is merged, on the trial merge
      // commit of the base. A conflict stops the run here, with the pull request still open.
      if (develop !== null) {
        await mergeOnTempBranch({ into: develop, tip: developTip, head: baseSha, message: developMessage, label: base, holds: false })
      }

      // GitHub makes this merge on the base's tip at that moment, under the rules of the base. Its
      // merge commit is what the release is built from.
      baseSha = await mergePull({ github, core, owner, repo, pull: openPull, sha: branchSha, base, nothingMerged })
      await confirmPullMerge({ github, owner, repo, pull: openPull, sha: baseSha, branch, branchSha, base, baseTip, develop })
      // GitHub merged on the base's tip at that moment, which may hold another version than the
      // trial merge did.
      const merged = `${base} has the release, because pull request #${openPull.number} was merged`
      await assertCommitHoldsVersion({
        github,
        owner,
        repo,
        ref: baseSha,
        version,
        subject: `The merge of pull request #${openPull.number} (${shortSha(baseSha)})`,
        where: `in the merge of pull request #${openPull.number}`,
        advice: () => `. ${base} received a commit that changed the version after the merges were tried.`,
        closing:
          `${develop === null ? `${merged}.` : `${merged}, and ${develop} was not changed.`} The release cannot go on from that ` +
          'commit. Finish it by hand, or release another version.',
      })
      core.info(`${base} received ${branch} through pull request #${openPull.number} (${openPull.html_url}).`)

      // Develop receives the pull request's merge commit, not the trial one, which is on no branch.
      // The base holds the release from here on, so a failure message says that instead of
      // "Nothing was merged". The next run finds the release on the base and merges only into develop.
      if (develop !== null) {
        const baseState = `${base} has the release, because pull request #${openPull.number} was merged`
        // A run that found the pull request by the release branch was started on that branch. A
        // repository that deletes the branch of a merged pull request has just deleted it, and the
        // next run needs the branch back. So every message from here on says to restore it.
        const restore =
          pullNumber === null
            ? ` If GitHub deleted ${branch} when the pull request was merged, restore the branch on the pull request before the next run.`
            : ''
        const afterPull = `${baseState}, and ${develop} does not have it yet.${restore}`
        const developMerge = await mergeOnTempBranch({
          into: develop,
          tip: developTip,
          head: baseSha,
          message: developMessage,
          label: base,
          holds: false,
          tempBranch: `${tempPrefix}-pr/${develop}`,
          resolve:
            `Merge ${base} into ${develop} by hand, resolve the conflict and push ${develop}. Then run this step again. ` +
            'It finds the merges done and goes on with the release.',
          closing: afterPull,
        })
        mergedDevelop = true
        await moveBranches({
          github,
          core,
          owner,
          repo,
          moves: [{ branch: develop, from: developTip, to: developMerge.sha }],
          nothingMerged: afterPull,
          unchanged: afterPull,
          baseState: `${baseState}.${restore}`,
          whenPullRequired,
        })
      }
    }
  } finally {
    // The temporary branches are deleted after the update, not before. Until the update, they are
    // the only branches that hold the merge commits.
    await deleteTempBranches({ github, core, owner, repo, names: tempBranches })
  }

  // One item of the list the deploy's actions write to the job summary, with each branch as a link.
  const url = repositoryUrl(env, { owner, repo })
  const link = (name) => branchLink(url, name)
  const did = (merged, from, into) => (merged ? `merged ${link(from)} into ${link(into)}` : `${link(into)} already had ${link(from)}`)
  const throughPull = openPull === null ? '' : ` through ${markdownLink(`pull request #${openPull.number}`, openPull.html_url)}`
  const developPart = develop === null ? 'no develop branch to merge back into' : did(mergedDevelop, base, develop)
  await core.summary.addRaw(`- **Release ${version}:** ${did(mergedBase, branch, base)}${throughPull}, ${developPart}.`, true).write()

  // These outputs are the last thing the step writes: a step that failed, on the summary above or
  // anywhere before, leaves them empty, so a caller that reads `already-published == 'no'` under
  // `continue-on-error` skips its writes without checking the step's outcome as well. `conflict`
  // is the one output a failure sets, in mergeInto, before it throws on a merge conflict.
  core.setOutput('branch', branch)
  core.setOutput('version', version)
  core.setOutput('base-branch', base)
  core.setOutput('base-sha', baseSha)
  core.setOutput('develop-branch', develop ?? '')
  core.setOutput('conflict', '')
  // Whether the version was already published when the step started, so a caller can skip what
  // its deploy would otherwise repeat on a published retry: release-publish skips the release by
  // itself, but a zip copied to a site or a version written there is not idempotent.
  core.setOutput('already-published', tagged ? 'yes' : 'no')
}

module.exports = {
  runMerge,
  runPreflight,
  validateVersion,
  validateBranch,
  readHead,
  readPullNumber,
  mergeMessage,
  isConflict,
}
