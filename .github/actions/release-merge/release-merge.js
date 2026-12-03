'use strict'

/**
 * Merges a release: the release branch into the base branch (`main`, or `master` where that is the
 * name), then the base branch back into develop. Publishing the GitHub release is the caller's,
 * after this action and its build, at the commit this one leaves on the base (`base-sha`).
 *
 * runMerge checks the inputs and the version against the repository's tags, then asks GitHub for
 * the two merges. Each is made on a temporary branch first, and the base and develop then move to
 * their merge commits in one update, both or neither: a conflict in either merge leaves the two as
 * they were. Everything goes through the Octokit github-script supplies: the action reads and
 * writes no checkout, so a test runs it against a recorded client and asserts the requests.
 *
 * Every step is safe to run again after a late failure: a branch that already holds the release
 * has nothing to merge, and a run that finds both that way writes nothing, temporary branches included.
 */

const { validateVersion: validateReleaseVersion } = require('../../lib/versions.js')
const { readRepository, isNotFound, readTag, repositoryUrl, branchLink } = require('../../lib/github.js')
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
 * @param {object} options.github The Octokit github-script supplies.
 * @param {string} options.owner  The repository owner.
 * @param {string} options.repo   The repository name.
 * @param {string} options.branch The branch, known to exist, for the message.
 * @param {string} options.ref    The commit to read at: the branch's tip as it was read, so every
 *                                read sees the same commit whatever is pushed to the branch meanwhile.
 * @param {string} options.file   The path in the repository.
 *
 * @throws {Error} When the read fails for any reason but 404.
 *
 * @returns {Promise<string|null>} The contents, or null when the branch has no such file (or the
 *          path is a directory).
 */
async function fileAt({ github, owner, repo, branch, ref, file }) {
  let data
  try {
    data = (await github.rest.repos.getContent({ owner, repo, path: file, ref })).data
  } catch (error) {
    if (isNotFound(error)) {
      return null
    }

    throw new Error(`Reading ${file} on ${branch} failed (HTTP ${error.status}): ${error.message}. Nothing was merged.`)
  }

  if (Array.isArray(data) || data.type !== 'file') {
    return null
  }

  return Buffer.from(data.content, 'base64').toString('utf8')
}

/**
 * Checks that the version to release is the one the release branch holds, in every file .puprc lists
 * under paths.versions. The tag and the title of the release come from `version`, so a value other
 * than what release-prep wrote into the branch would publish the code under the wrong version.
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
async function assertBranchHoldsVersion({ github, owner, repo, branch, ref, version }) {
  const read = (file) => fileAt({ github, owner, repo, branch, ref, file })
  const files = readVersionFiles(await read('.puprc'), 'Nothing was merged.')

  for (const { file, regex } of files) {
    const content = await read(file)
    if (content === null) {
      throw new Error(`${file}, which .puprc lists under paths.versions, is not on ${branch}. Nothing was merged.`)
    }

    let found
    try {
      found = versionIn(content, regex)
    } catch (error) {
      throw new Error(
        `The regex .puprc gives for ${file} (${regex}) is not one JavaScript accepts: ${error.message}. ` +
          'Nothing was merged.'
      )
    }
    if (found === null) {
      throw new Error(
        `${file} on ${branch} holds no version where .puprc expects one (${regex}). Nothing was merged.`
      )
    }
    if (found !== version) {
      throw new Error(
        `${branch} holds ${found} in ${file}, not ${version}. The version to release has to be the one ` +
          'the branch was prepared with; check the version, or prepare the branch again. Nothing was merged.'
      )
    }
  }
}

/**
 * Whether a commit contains a branch: the tag of a published version against the release branch,
 * and the tip of the base or of develop against what is about to be merged into it.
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
 * Whether a commit is the one that merged the branch: one of its parents is the branch's tip. The
 * API never fast-forwards, so the merge of a release branch into the base is always a merge commit
 * with the branch's tip as a parent; a commit pushed on top of it, bump or not, has other parents.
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
 * @returns {Promise<boolean>} True when `ref` is one of the commit's parents.
 */
async function commitMergesBranch({ github, owner, repo, branch, ref, sha }) {
  try {
    const { data } = await github.rest.repos.getCommit({ owner, repo, ref: sha })

    return (data.parents ?? []).some((parent) => parent.sha === ref)
  } catch (error) {
    throw new Error(`Reading ${sha} to check it merged ${branch} failed (HTTP ${error.status}): ${error.message}. Nothing was merged.`)
  }
}

/**
 * Creates the temporary branch a merge is tried on, at the tip of the branch the merge is for.
 *
 * The merge endpoint has no dry run: it writes the merge commit to the branch it is given. Given
 * the base or develop itself, the first merge would be on the remote before the second was tried.
 *
 * @param {object} options
 * @param {object} options.github        The Octokit github-script supplies.
 * @param {string} options.owner         The repository owner.
 * @param {string} options.repo          The repository name.
 * @param {string} options.name          The temporary branch to create.
 * @param {string} options.sha           The commit to create it at.
 * @param {string} options.nothingMerged The sentence that closes the message: no branch was written.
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

    // "Reference already exists" is GitHub's answer for a name that is taken, which a token or a
    // rule has nothing to do with. Any other answer, "Reference update failed" for a rule that
    // restricts who creates branches and for a branch named release-merge alike, gets both causes.
    if (error?.status === 422 && /already exists/i.test(String(error?.message))) {
      throw new Error(
        `${whatFailed} A branch of that name is left from another run of this step: delete it, then run this ` +
          `step again. ${nothingMerged}`
      )
    }

    throw new Error(
      `${whatFailed} Each merge is tried on a temporary branch first, so the token and the repository's rules have ` +
        `to allow creating and deleting it, and the repository cannot have a branch named release-merge. ${nothingMerged}`
    )
  }
}

/**
 * Deletes the temporary branches of a run, whatever the run did with them.
 *
 * A branch that cannot be deleted is a warning, not a failure: by then the release is merged or
 * the run has already failed with its own message, and nothing reads a temporary branch.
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
 * Makes one merge commit, on a temporary branch at the tip of the branch the commit is for. That
 * branch is not written here: moveBranches moves it to the commit once every merge is made.
 *
 * GitHub makes the merge commit under the token's identity and signs it. A conflict prints the
 * MERGE_CONFLICT marker on a line of its own, where the release dashboard looks for it, and fails.
 * A tip that already holds the head is found before this, by runMerge, so no temporary branch is made
 * for it; the 204 the endpoint answers in that case is read the same way all the same.
 *
 * @param {object} options
 * @param {object} options.github        The Octokit github-script supplies.
 * @param {object} options.core          The @actions/core toolkit.
 * @param {string} options.owner         The repository owner.
 * @param {string} options.repo          The repository name.
 * @param {string} options.into          The branch the merge is for, e.g. `main`.
 * @param {string} options.tempBranch    The temporary branch the merge is made on, at `tip`.
 * @param {string} options.tip           The commit `into` was read at.
 * @param {string} options.head          What is merged: a commit hash.
 * @param {string} options.message       The merge commit message.
 * @param {string} options.label         How to name `head` in the log, e.g. `release/M26.test`.
 * @param {string} options.branch        The release branch: what a person merges into `into` to
 *                                       resolve a conflict, whichever merge it was.
 * @param {string} options.nothingMerged The sentence that closes a failure message: no branch was
 *                                       written.
 *
 * @throws {Error} When the merge conflicts or GitHub refuses it.
 *
 * @returns {Promise<{merged: boolean, sha: string}>} Whether a merge commit was made, and the commit
 *          `into` is to hold: the merge commit, or `tip` when there was nothing to merge.
 */
async function mergeInto({ github, core, owner, repo, into, tempBranch, tip, head, message, label, branch, nothingMerged }) {
  let response
  try {
    response = await github.rest.repos.merge({ owner, repo, base: tempBranch, head, commit_message: message })
  } catch (error) {
    if (isConflict(error)) {
      // The merge back takes the base, not the release branch, so it can also conflict with a
      // commit that only the base has. Merging the release branch by hand shows no conflict then,
      // and the next run stops on this line again: the second sentence is the way out.
      const howToResolve =
        `Merge ${branch} into ${into} by hand, resolve the conflict and push, then run this step again.` +
        (label === branch
          ? ''
          : ` If ${into} already holds ${branch}, the conflict is with a commit of ${label} that ${into} lacks: ` +
            `merge ${label} into ${into} as well.`)

      // core.info prints a plain line: the marker has to open an output line to count, see the README.
      core.setOutput('conflict', into)
      core.info(`MERGE_CONFLICT: merging ${label} into ${into} conflicted. ${howToResolve} ${nothingMerged}`)
      throw new Error(`Merging ${label} into ${into} stopped on a conflict. ${howToResolve} ${nothingMerged}`)
    }

    throw new Error(`Merging ${label} into ${into} failed (HTTP ${error?.status}): ${error?.message}. ${nothingMerged}`)
  }

  if (response.status === 204) {
    core.info(`${into} already has ${label}: nothing to merge.`)

    return { merged: false, sha: tip }
  }

  return { merged: true, sha: response.data.sha }
}

/**
 * The mutation that moves several branches at once: GitHub applies every update or none. The REST
 * API moves one ref per request, so two requests could move the base and then be refused for
 * develop, which is the state the temporary branches exist to avoid.
 */
const UPDATE_REFS = `mutation ($input: UpdateRefsInput!) {
  updateRefs(input: $input) {
    clientMutationId
  }
}`

/**
 * What GitHub answered to a failed update, on one line.
 *
 * A refusal comes as GraphQL errors, which Octokit joins with a line break before each. A request
 * that got no usable answer has a status and a message instead.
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
 * Reads where the branches of a failed update are now, and whether each holds its merge commit.
 *
 * GitHub's answer does not say: a branch that moved gets the same "Something went wrong" as a
 * failure on GitHub's side, and a request that got no answer may have been applied.
 *
 * A tip that is neither the one the merge was made on nor the merge commit is compared with the
 * merge commit. A tip that descends from it means the update was applied and the branch received a
 * commit afterwards; read as "the branch moved before the update", the message would say nothing
 * was merged about a branch that holds the release.
 *
 * @param {object}   options
 * @param {object}   options.github The Octokit github-script supplies.
 * @param {string}   options.owner  The repository owner.
 * @param {string}   options.repo   The repository name.
 * @param {object[]} options.moves  `{branch, from, to}` per branch.
 *
 * @returns {Promise<object[]>} Each move with `currentTip`, the branch's tip or null when it could
 *          not be read, and `hasMergeCommit`: whether that tip is the merge commit or descends from
 *          it, or null when that could not be found out.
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
      // Left as null: the message says what could not be read or compared.
    }
    states.push({ ...move, currentTip, hasMergeCommit })
  }

  return states
}

/**
 * Moves the base and develop to their merge commits in one update, so the remote never holds one
 * merge without the other.
 *
 * Each branch is moved from the tip its merge was made on. A branch that is no longer at that tip
 * is refused, and GitHub then moves none of them; the merge commit descends from the tip, so the
 * move is a fast-forward and never needs to be forced.
 *
 * When the update fails, the branches are read again and the message says what they hold: a
 * failure only states what was checked, and each case asks something different of the reader.
 *
 * @param {object}   options
 * @param {object}   options.github        The Octokit github-script supplies.
 * @param {object}   options.core          The @actions/core toolkit.
 * @param {string}   options.owner         The repository owner.
 * @param {string}   options.repo          The repository name.
 * @param {object[]} options.moves         `{branch, from, to}` per branch: the tip it was read at
 *                                         and the merge commit made on that tip.
 * @param {string}   options.nothingMerged The sentence that closes a message when no branch was
 *                                         written.
 *
 * @throws {Error} When the repository cannot be read, a branch received a commit meanwhile, GitHub
 *                 does not move the branches, or the update failed and what they hold cannot be confirmed.
 *
 * @returns {Promise<void>} Resolves once the branches are moved, also when the request failed and
 *          the branches hold their merge commits all the same.
 */
async function moveBranches({ github, core, owner, repo, moves, nothingMerged }) {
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
  const shortSha = (sha) => sha.slice(0, 7)
  const states = await readBranchStates({ github, owner, repo, moves })

  // The request failed and the update went through: a connection lost after GitHub applied it. A
  // branch that received a commit since then holds its merge commit too.
  if (states.every(({ hasMergeCommit }) => hasMergeCommit === true)) {
    core.warning(
      `Moving ${branchListTogether} failed (${reason}), but the update was applied: ` +
        `${branchList} ${plural ? 'hold their merge commits' : 'holds its merge commit'}.`
    )

    return
  }

  // A branch that could not be read or compared, or one that holds its merge commit while another
  // does not.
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
        `${descriptions.join(', ')}. Check them before running this step again.`
    )
  }

  // From here on no branch holds its merge commit: that was checked, not taken from the tip being
  // another commit.
  const moved = states.filter(({ currentTip, from }) => currentTip !== from)
  if (moved.length > 0) {
    const movedList = moved
      .map(({ branch, from, currentTip }) => `${branch} (at ${shortSha(currentTip)}, the merge was made on ${shortSha(from)})`)
      .join(' and ')

    throw new Error(
      `${movedList} received a commit while the merges were being made, so GitHub moved ` +
        `${plural ? 'neither branch' : 'nothing'} (${reason}). Nothing was merged. Run this step again.`
    )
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
 * The two merges are written together or not at all. Each is made on a temporary branch, and the
 * base and develop move to their merge commits in one update once both exist. Written one after
 * the other, a conflict on develop would leave the release on the base with no tag and no build,
 * where a hotfix branch cut from the base would ship it.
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
 *                 merge conflicts, a branch moved while the merges were made, or a read or a write fails.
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
  const branchSha = await readBranchTip({ github, owner, repo, branch })
  if (head !== null && head !== branchSha) {
    throw new Error(
      `${branch} is at ${branchSha}, not at ${head}, the commit this run was started on: the branch ` +
        'moved after the run started, so its tip is not the commit that was built and reviewed. Start ' +
        'the deploy again on the branch as it is now. Nothing was merged.'
    )
  }

  // The tips of the base and develop are read once too: each merge is made on its tip, and the
  // branch moves from that tip to the merge commit or not at all.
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

  // Until the move at the end, the only branches written are the temporary ones, named after the
  // run so that no two runs share one. A failure from here on that found the base and develop where
  // they were closes with this sentence.
  const nothingMerged = `Nothing was merged: ${develop === null ? `${base} is as it was` : `${base} and ${develop} are as they were`}.`
  const tempPrefix = `release-merge/${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`
  const tempBranches = []
  const mergeOnTempBranch = async ({ into, tip, head, message, label, headIsNew = false }) => {
    // A tip that already holds the head has nothing to merge, which is what a retry after a late
    // failure finds for both branches. Asked before the temporary branch is created, so that run
    // writes nothing at all. A head this run has just made is on no branch yet: nothing to ask.
    if (!headIsNew && (await commitContainsBranch({ github, owner, repo, branch: label, ref: head, sha: tip }))) {
      core.info(`${into} already has ${label}: nothing to merge.`)

      return { merged: false, sha: tip }
    }

    const tempBranch = `${tempPrefix}/${into}`
    await createTempBranch({ github, owner, repo, name: tempBranch, sha: tip, nothingMerged })
    tempBranches.push(tempBranch)

    return mergeInto({ github, core, owner, repo, into, tempBranch, tip, head, message, label, branch, nothingMerged })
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
    })
    mergedBase = baseMerge.merged

    // base-sha is the commit the release is published at and built from. A merge that was made is
    // that merge commit, which holds the version the branch was just checked for. A retry that found
    // the merge done gets the base's tip, and that tip is only this release while nothing has been
    // merged or pushed since: a publish that failed after the deploy, then another release, then a
    // retry would build the later release's code and publish it under this version, since the
    // caller's deploy and publish each skip what they find done. So when the version is already
    // published, the retry builds the commit the tag was made from, what was published, and the base
    // moving on changes nothing; when it is not, the tip has to be the commit that merged the branch.
    baseSha = baseMerge.sha
    if (!mergedBase) {
      if (tagged) {
        baseSha = tagSha
        core.info(`${version} builds at ${tagSha}, the commit it was published from.`)
      } else if (!(await commitMergesBranch({ github, owner, repo, branch, ref: branchSha, sha: baseTip }))) {
        throw new Error(
          `${base} already had ${branch} and has moved on since: its tip ${baseTip} is not the commit that merged ` +
            `${branch}, so a build from it would publish other changes under ${version}. There is nothing left ` +
            `to merge for ${version}; finish it by hand at the commit that merged ${branch} into ${base}, or ` +
            `release another version. ${nothingMerged}`
        )
      }
    }

    const moves = mergedBase ? [{ branch: base, from: baseTip, to: baseSha }] : []

    // The second merge takes that commit, not the base's name, so develop receives exactly what is
    // being released even if the base moves on.
    if (develop === null) {
      core.info(`develop-branch is empty: ${base} is not merged back into a develop branch.`)
    } else {
      const developMerge = await mergeOnTempBranch({
        into: develop,
        tip: developTip,
        head: baseSha,
        message: `Merge ${base} back into ${develop} (${branch})`,
        label: base,
        headIsNew: mergedBase,
      })
      mergedDevelop = developMerge.merged
      if (mergedDevelop) {
        moves.push({ branch: develop, from: developTip, to: developMerge.sha })
      }
    }

    // Both merges exist: the branches move to them now, together. A retry that found a merge done
    // has nothing to move for that branch.
    if (moves.length > 0) {
      await moveBranches({ github, core, owner, repo, moves, nothingMerged })
    }
  } finally {
    // After the move, not before: until then the temporary branches are what keeps the merge commits.
    await deleteTempBranches({ github, core, owner, repo, names: tempBranches })
  }

  // One item of the list the deploy's actions write to the job summary, with each branch as a link.
  const url = repositoryUrl(env, { owner, repo })
  const link = (name) => branchLink(url, name)
  const did = (merged, from, into) => (merged ? `merged ${link(from)} into ${link(into)}` : `${link(into)} already had ${link(from)}`)
  const developPart = develop === null ? 'no develop branch to merge back into' : did(mergedDevelop, base, develop)
  await core.summary.addRaw(`- **Release ${version}:** ${did(mergedBase, branch, base)}, ${developPart}.`, true).write()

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
  mergeMessage,
  isConflict,
}
