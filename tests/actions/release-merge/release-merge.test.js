'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')

const {
  runMerge,
  runPreflight,
  validateVersion,
  validateBranch,
  readHead,
  readPullNumber,
  mergeMessage,
  isConflict,
} = require('../../../.github/actions/release-merge/release-merge.js')
const { coreWithOutputs, octokitFor } = require('../../support/actions.js')

/**
 * The environment the manifest hands the merge step.
 *
 * @param {object} overrides Inputs to change.
 *
 * @returns {object} The environment.
 */
function mergeEnv(overrides = {}) {
  return {
    INPUT_BRANCH: 'release/M26.test',
    INPUT_VERSION: '4.17.0',
    INPUT_BASE_BRANCH: 'main',
    INPUT_DEVELOP_BRANCH: 'develop',
    GITHUB_REPOSITORY: 'stellarwp/plugin',
    GITHUB_RUN_ID: '77',
    GITHUB_RUN_ATTEMPT: '1',
    ...overrides,
  }
}

/** The .puprc of the fixture: the plugin header and the readme's Stable tag hold the version. */
const PUPRC = {
  paths: {
    versions: [
      { file: 'plugin.php', regex: '(Version: )(.+)' },
      { file: 'readme.txt', regex: '(Stable tag: )(.+)' },
    ],
  },
}

/** The tips of the three branches, as a plugin repository has them after release prep. */
const TIP = {
  'release/M26.test': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  main: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  develop: 'cccccccccccccccccccccccccccccccccccccccc',
}

/** The temporary branches of run 77, first attempt. Each merge is made on one of them before a branch moves. */
const TEMP = {
  main: 'release-merge/77-1/main',
  develop: 'release-merge/77-1/develop',
}

/** The repository's node ID. The mutation that moves the branches takes it to name the repository. */
const REPOSITORY_ID = 'R_kgDOplugin'

/** The merge commits GitHub answers with: the release on main, then main on develop. */
const MERGED = {
  main: 'dddddddddddddddddddddddddddddddddddddddd',
  develop: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
}

/** The commit a published 4.17.0 is tagged at, and the tag object of an annotated one. */
const TAG_COMMIT = 'ffffffffffffffffffffffffffffffffffffffff'
const TAG_OBJECT = '1111111111111111111111111111111111111111'

const REPO = '/repos/stellarwp/plugin'

/** The repository paths the action reads and writes, as a real Octokit spells them. */
const API = {
  tag: `${REPO}/git/ref/tags%2F4.17.0`,
  tagObject: `${REPO}/git/tags/${TAG_OBJECT}`,
  releaseByTag: `${REPO}/releases/tags/4.17.0`,
  branch: (name) => `${REPO}/branches/${encodeURIComponent(name)}`,
  // The files are read at the release branch's tip, the commit, not at the branch by name.
  file: (name, ref = TIP['release/M26.test']) => `${REPO}/contents/${name}?ref=${encodeURIComponent(ref)}`,
  compare: (sha, ref = TIP['release/M26.test']) => `${REPO}/compare/${encodeURIComponent(`${ref}...${sha}`)}`,
  commit: (sha) => `${REPO}/commits/${sha}`,
  merges: `${REPO}/merges`,
  repository: REPO,
  refs: `${REPO}/git/refs`,
  ref: (name) => `${REPO}/git/refs/${encodeURIComponent(`heads/${name}`)}`,
  graphql: '/graphql',
  // The open pull requests from a branch of this repository into a base branch.
  pulls: (branch = 'release/M26.test', base = 'main', state = 'open') =>
    `${REPO}/pulls?state=${state}&head=${encodeURIComponent(`stellarwp:${branch}`)}&base=${encodeURIComponent(base)}&per_page=100`,
  // The closed pull requests, merged or not, of the same branch into the same base.
  closedPulls: (branch = 'release/M26.test', base = 'main') => API.pulls(branch, base, 'closed'),
  pull: (number) => `${REPO}/pulls/${number}`,
  pullMerge: (number) => `${REPO}/pulls/${number}/merge`,
  rules: (branch = 'main') => `${REPO}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
}

/** The release pull request of the fixture: from the release branch into main, at the branch's tip. */
const PULL_NUMBER = 42
const PULL_URL = 'https://github.com/stellarwp/plugin/pull/42'

/** The merge commit GitHub answers with when it merges the release pull request. */
const PULL_MERGED = '2222222222222222222222222222222222222222'

/** The second temporary branch for develop: the merge of the pull request's merge commit is made on it. */
const TEMP_AFTER_PULL = 'release-merge/77-1-pr/develop'

/**
 * A pull request as the API answers it, with the fields the action reads.
 *
 * @param {object} overrides Fields to change.
 *
 * @returns {object} The pull request.
 */
function pull(overrides = {}) {
  return {
    number: PULL_NUMBER,
    html_url: PULL_URL,
    state: 'open',
    merged: false,
    head: { ref: 'release/M26.test', sha: TIP['release/M26.test'], repo: { full_name: 'stellarwp/plugin' } },
    base: { ref: 'main' },
    ...overrides,
  }
}

/**
 * What GitHub answers to the merge of a pull request. The refusals are the texts GitHub sent to
 * real merges under a ruleset, line breaks included. `checks` is the answer when more than one
 * required check has not passed: GitHub then counts the checks and names none.
 */
const PULL_MERGE = {
  done: { status: 200, body: { sha: PULL_MERGED, merged: true, message: 'Pull Request successfully merged' } },
  unapproved: {
    status: 405,
    body: { message: 'Repository rule violations found\n\nAt least 1 approving review is required by reviewers with write access.\n\n' },
  },
  check: { status: 405, body: { message: 'Repository rule violations found\n\nRequired status check "ci / tests" is expected.\n\n' } },
  failing: { status: 405, body: { message: 'Repository rule violations found\n\nRequired status check "ci / tests" is failing.\n\n' } },
  checks: {
    status: 405,
    body: { message: 'Repository rule violations found\n\n3 of 3 required status checks have not succeeded: 2 expected and 1 failing.\n\n' },
  },
  method: { status: 405, body: { message: 'Merge commits are not allowed on this repository.' } },
  moved: { status: 409, body: { message: 'Head branch was modified. Review and try the merge again.' } },
  unanswered: { status: 502, body: { message: 'Server Error' } },
}

/**
 * The rule that answers the merge of the fixture's pull request.
 *
 * @param {object} answer One of PULL_MERGE.
 *
 * @returns {object} The rule.
 */
function pullMerge(answer = PULL_MERGE.done) {
  return { method: 'PUT', path: API.pullMerge(PULL_NUMBER), ...answer }
}

/** A branch rule that requires a pull request, as the rules endpoint lists it. */
const PULL_REQUEST_RULE = { type: 'pull_request', parameters: { required_approving_review_count: 1 } }

/**
 * The rule for a commit read, answering with its parents: a merge commit of the release branch
 * into main has main's old tip and the branch's tip; any other commit has other parents.
 *
 * @param {string}   sha     The commit.
 * @param {string[]} parents Its parents' hashes.
 *
 * @returns {object} The rule.
 */
function commit(sha, parents) {
  return { method: 'GET', path: API.commit(sha), body: { sha, parents: parents.map((parent) => ({ sha: parent })) } }
}

const RELEASE_URL = 'https://github.com/stellarwp/plugin/releases/tag/4.17.0'

/** Rules under which the version is tagged and its release published, as a retry finds. */
const PUBLISHED = [
  { method: 'GET', path: API.tag, body: { ref: 'refs/tags/4.17.0', object: { sha: TAG_COMMIT, type: 'commit' } } },
  { method: 'GET', path: API.releaseByTag, body: { html_url: RELEASE_URL } },
]

/**
 * Rules for the branches the action reads: each answers with its tip.
 *
 * @param {string[]} names The branches the repository has.
 *
 * @returns {object[]} One rule per branch.
 */
function branches(names = Object.keys(TIP)) {
  return names.map((name) => ({ method: 'GET', path: API.branch(name), body: { name, commit: { sha: TIP[name] } } }))
}

/**
 * Rules for the files the action reads from a branch, as the contents endpoint sends them. A file
 * set to null is absent: no rule, so the read answers 404.
 *
 * @param {object} contents File name to contents; the fixture's defaults hold 4.17.0 everywhere.
 * @param {string} ref      The commit the files are read at: the release branch's tip, or the
 *                          base's tip on a retry that found the merge done.
 *
 * @returns {object[]} One rule per present file.
 */
function files(contents = {}, ref = TIP['release/M26.test']) {
  const all = {
    '.puprc': JSON.stringify(PUPRC),
    'plugin.php': 'Version: 4.17.0\n',
    'readme.txt': 'Stable tag: 4.17.0\n',
    ...contents,
  }

  return Object.entries(all)
    .filter(([, body]) => body !== null)
    .map(([name, body]) => ({
      method: 'GET',
      path: API.file(name, ref),
      body: { type: 'file', path: name, encoding: 'base64', content: Buffer.from(body).toString('base64') },
    }))
}

/**
 * The body of a merge commit as the merge endpoint answers it. The first parent is the commit that
 * the merge was made on, the second is the commit that was merged.
 *
 * @param {string}   sha     The merge commit.
 * @param {string[]} parents Its parents' hashes.
 *
 * @returns {object} The body.
 */
function mergeCommit(sha, parents) {
  return { sha, parents: parents.map((parent) => ({ sha: parent })) }
}

/** What the merge endpoint answers: a merge commit, nothing to merge, or a refusal. */
const MERGE = {
  main: { status: 201, body: mergeCommit(MERGED.main, [TIP.main, TIP['release/M26.test']]) },
  develop: { status: 201, body: mergeCommit(MERGED.develop, [TIP.develop, MERGED.main]) },
  done: { status: 204 },
  conflict: { status: 409, body: { message: 'Merge conflict' } },
  moved: { status: 409, body: { message: 'Base branch was modified. Review and try the merge again.' } },
}

/**
 * The rule for the merge endpoint, answering each request with the next entry.
 *
 * @param {object[]} responses What each merge request is answered with, in order.
 *
 * @returns {object} The rule.
 */
function merges(responses) {
  return { method: 'POST', path: API.merges, responses }
}

/**
 * The answers to the mutation that moves the branches. The first three are what GitHub sent to real
 * updates:
 *
 * - `done`: the update was applied.
 * - `moved`: a branch is no longer at the tip that it was read at. GitHub names neither the branch
 *   nor the reason.
 * - `protected`: the base only takes pull requests.
 * - `unanswered`: the request got no usable answer.
 *
 * `restricted` is a refusal that names a rule and no pull request.
 */
const MOVE = {
  done: { body: { data: { updateRefs: { clientMutationId: null } } } },
  moved: {
    body: {
      errors: [
        {
          message:
            'Something went wrong while executing your query on 2026-12-02T22:36:20Z. Please include `0F82:23A134:76FFF:C508E:6B109D62` when reporting this issue.',
        },
      ],
    },
  },
  protected: {
    body: {
      data: { updateRefs: null },
      errors: [
        {
          type: 'UNPROCESSABLE',
          path: ['updateRefs'],
          locations: [{ line: 2, column: 3 }],
          message: "Branch 'refs/heads/main' is protected: Changes must be made through a pull request..",
        },
      ],
    },
  },
  unanswered: { status: 502, body: { message: 'Server Error' } },
  restricted: {
    body: {
      data: { updateRefs: null },
      errors: [{ type: 'UNPROCESSABLE', path: ['updateRefs'], message: "Branch 'refs/heads/main' is protected: Cannot update this protected ref.." }],
    },
  },
}

/**
 * Makes a branch answer differently from its second read on. The second read is the one that the
 * action makes after a failed update.
 *
 * @param {object[]} rules The rules, with one per branch as `branches` builds them.
 * @param {object}   later Maps a branch name to the tip that the second read returns, or to a whole
 *                         response.
 *
 * @returns {object[]} The rules, with those branches answering their first read as before.
 */
function readAgain(rules, later) {
  return rules.map((rule) => {
    const name = Object.keys(later).find((branch) => rule.method === 'GET' && rule.path === API.branch(branch))
    if (name === undefined) {
      return rule
    }

    const first = rule.responses?.[0] ?? { body: rule.body }
    const second = typeof later[name] === 'string' ? { body: { name, commit: { sha: later[name] } } } : later[name]

    return { method: rule.method, path: rule.path, responses: [first, second] }
  })
}

/**
 * The rule that answers that one commit already holds another. The action asks this before it makes
 * a temporary branch, and a retry after a late failure gets this answer for the base and for develop.
 *
 * @param {string} tip  The commit asked about: the tip of the base or of develop.
 * @param {string} head The commit that `tip` holds. Defaults to the release branch's tip.
 *
 * @returns {object} The rule.
 */
function holds(tip, head = TIP['release/M26.test']) {
  return { method: 'GET', path: API.compare(tip, head), body: { status: 'ahead' } }
}

/**
 * The rules of the common case: no tag, three branches, a prepared release branch that main does
 * not hold yet, both merges made on their temporary branches, and the two branches moved together.
 *
 * @param {object}   options
 * @param {object[]} options.tag      Rules for the tag and release reads; none for an untagged version.
 * @param {string[]} options.branches The branches the repository has.
 * @param {object}   options.files    Files of the release branch to change from the fixture.
 * @param {object[]} options.merges   What the merge requests are answered with.
 * @param {object}   options.tempBranch What creating a temporary branch is answered with.
 * @param {object}   options.cleanup  What deleting a temporary branch is answered with.
 * @param {object}   options.move     What the mutation that moves the branches is answered with.
 * @param {object[]} options.pulls    The open pull requests from the release branch into main.
 * @param {object}   options.closedPulls What listing the closed ones is answered with.
 * @param {object}   options.rules    What reading the rules of main is answered with.
 * @param {object}   options.developRules What reading the rules of develop is answered with.
 * @param {object[]} options.extra    Any other rule.
 *
 * @returns {object[]} The rules.
 */
function repositoryWith({
  tag = [],
  branches: names = Object.keys(TIP),
  files: contents = {},
  merges: answers = [MERGE.main, MERGE.develop],
  tempBranch = { status: 201, body: {} },
  cleanup = { status: 204 },
  move = MOVE.done,
  pulls = [],
  closedPulls = { body: [] },
  rules = { body: [] },
  developRules = { body: [] },
  extra = [],
} = {}) {
  return [
    ...tag,
    ...branches(names),
    ...files(contents),
    { method: 'GET', path: API.compare(TIP.main), body: { status: 'diverged' } },
    { method: 'GET', path: API.pulls(), body: pulls },
    { method: 'GET', path: API.closedPulls(), ...closedPulls },
    { method: 'GET', path: API.rules(), ...rules },
    { method: 'GET', path: API.rules('develop'), ...developRules },
    merges(answers),
    { method: 'POST', path: API.refs, ...tempBranch },
    { method: 'DELETE', path: API.ref(TEMP.main), ...cleanup },
    { method: 'DELETE', path: API.ref(TEMP.develop), ...cleanup },
    { method: 'GET', path: API.repository, body: { node_id: REPOSITORY_ID } },
    { method: 'POST', path: API.graphql, ...move },
    ...extra,
    // The version files of the commits that the release is built from: the merge of the release
    // branch into main, and the merge of the pull request. They come last, so a test's own rule for
    // one of them wins.
    ...files({}, MERGED.main),
    ...files({}, PULL_MERGED),
  ]
}

/**
 * Each request as `METHOD path`, for asserting what the action asked the API and in which order.
 *
 * @param {object[]} requests The requests recordingFetch recorded.
 *
 * @returns {string[]} One line per request.
 */
function requested(requests) {
  return requests.map((request) => `${request.method} ${request.path}`)
}

/**
 * The bodies of the merge requests, in order.
 *
 * @param {object[]} requests The requests recordingFetch recorded.
 *
 * @returns {object[]} `{base, head, commit_message}` per merge asked for.
 */
function mergesAsked(requests) {
  return requests.filter((request) => request.method === 'POST' && request.path === API.merges).map((request) => request.body)
}

/**
 * The branch updates in each mutation that was sent, in order: one entry per mutation.
 *
 * @param {object[]} requests The requests recordingFetch recorded.
 *
 * @returns {object[][]} `{name, beforeOid, afterOid}` per branch, per mutation.
 */
function movesAsked(requests) {
  return requests
    .filter((request) => request.method === 'POST' && request.path === API.graphql)
    .map((request) => {
      assert.match(request.body.query, /updateRefs\(input: \$input\)/)
      assert.strictEqual(request.body.variables.input.repositoryId, REPOSITORY_ID)

      return request.body.variables.input.refUpdates
    })
}

/**
 * The writes to the repository, in order, as `METHOD path`: everything but the reads.
 *
 * @param {object[]} requests The requests recordingFetch recorded.
 *
 * @returns {string[]} One line per write.
 */
function written(requests) {
  return requested(requests.filter((request) => request.method !== 'GET'))
}

/** The writes of a run that made both merges and moved nothing: it creates the temporary branches, then deletes them. */
const TEMP_ONLY = [
  `POST ${API.refs}`,
  `POST ${API.merges}`,
  `POST ${API.refs}`,
  `POST ${API.merges}`,
  `DELETE ${API.ref(TEMP.main)}`,
  `DELETE ${API.ref(TEMP.develop)}`,
]

describe('release-merge', () => {
  describe('validateVersion', () => {
    it('accepts three or four numeric parts, the shape the dashboard publishes', () => {
      assert.strictEqual(validateVersion('4.17.0'), '4.17.0')
      assert.strictEqual(validateVersion('4.17.0.1'), '4.17.0.1')
    })

    it('reads the version without surrounding whitespace', () => {
      assert.strictEqual(validateVersion(' 4.17.0\n'), '4.17.0')
    })

    it('refuses an empty version, saying the run was dispatched without one', () => {
      assert.throws(() => validateVersion(''), /No version was given.*Nothing was merged/s)
      assert.throws(() => validateVersion(undefined), /No version was given/)
    })

    it('refuses a pre-release, a leading v and fewer than three parts', () => {
      for (const version of ['4.17.0-beta.1', 'v4.17.0', '4.17', '4.17.0.1.2', '4..0']) {
        assert.throws(() => validateVersion(version), /three or four numeric parts.*Nothing was merged/s, version)
      }
    })
  })

  describe('validateBranch', () => {
    it('takes an empty value only for an optional input, as develop-branch is', () => {
      assert.strictEqual(validateBranch('', 'develop-branch', { optional: true }), null)
      assert.strictEqual(validateBranch('  ', 'develop-branch', { optional: true }), null)
      assert.strictEqual(validateBranch('develop', 'develop-branch', { optional: true }), 'develop')
      assert.throws(() => validateBranch('', 'base-branch'), /No base-branch was given/)
    })

    it('accepts a branch name', () => {
      assert.strictEqual(validateBranch(' release/M26.test ', 'branch'), 'release/M26.test')
    })

    it('refuses an empty branch, naming the input', () => {
      assert.throws(() => validateBranch('', 'develop-branch'), /develop-branch.*Nothing was merged/s)
    })

    it('refuses a full ref, naming the branch to pass instead', () => {
      assert.throws(() => validateBranch('refs/heads/main', 'base-branch'), /pass the branch name.*'main'/s)
    })
  })

  describe('readHead', () => {
    it('reads a full commit hash, lower-cased, and an empty value as no check', () => {
      assert.strictEqual(readHead(` ${TIP.main.toUpperCase()} `), TIP.main)
      assert.strictEqual(readHead(''), null)
      assert.strictEqual(readHead(undefined), null)
    })

    it('refuses anything but a full hash: a branch name would be read at run time again', () => {
      for (const value of ['main', 'aaaaaaa', 'refs/heads/main', `${TIP.main}0`]) {
        assert.throws(() => readHead(value), /is not a full commit hash.*github\.sha.*Nothing was merged/s, value)
      }
    })
  })

  describe('readPullNumber', () => {
    it('reads a number, and nothing from an empty value', () => {
      assert.strictEqual(readPullNumber('42'), 42)
      assert.strictEqual(readPullNumber(' 8683 '), 8683)
      assert.strictEqual(readPullNumber(''), null)
      assert.strictEqual(readPullNumber(undefined), null)
    })

    it('refuses anything but digits, and zero', () => {
      for (const value of ['#42', 'abc', '4.2', '-1', '0', '042x']) {
        assert.throws(() => readPullNumber(value), /is not a pull request number.*Nothing was merged/, value)
      }
    })
  })

  describe('mergeMessage', () => {
    it('names what was merged into what', () => {
      assert.strictEqual(mergeMessage('release/M26.test', 'main'), 'Merge release/M26.test into main')
    })
  })

  describe('isConflict', () => {
    it('recognises the 409 GitHub answers a conflicting merge with', () => {
      assert.strictEqual(isConflict({ status: 409, message: 'Merge conflict' }), true)
    })

    it('does not read the 409 for a base that moved, or any other failure, as a conflict', () => {
      assert.strictEqual(isConflict({ status: 409, message: 'Base branch was modified. Review and try the merge again.' }), false)
      assert.strictEqual(isConflict({ status: 404, message: 'Base does not exist' }), false)
      assert.strictEqual(isConflict({ status: 422, message: 'Validation Failed' }), false)
    })
  })

  describe('runPreflight', () => {
    it('finds nothing when the version was never tagged', async () => {
      const { github, requests } = await octokitFor([])

      const result = await runPreflight({ github, owner: 'stellarwp', repo: 'plugin', version: '4.17.0' })

      assert.deepStrictEqual(result, { tagged: false, tagSha: null, releaseUrl: null })
      assert.deepStrictEqual(requested(requests), [`GET ${API.tag}`])
    })

    it('finds the published release and the tagged commit when the tag exists, so a retry can go on', async () => {
      const { github, requests } = await octokitFor(PUBLISHED)

      const result = await runPreflight({ github, owner: 'stellarwp', repo: 'plugin', version: '4.17.0' })

      assert.deepStrictEqual(result, { tagged: true, tagSha: TAG_COMMIT, releaseUrl: RELEASE_URL })
      assert.deepStrictEqual(requested(requests), [`GET ${API.tag}`, `GET ${API.releaseByTag}`])
    })

    it('reads the commit behind an annotated tag, since the ref points at the tag object', async () => {
      const { github, requests } = await octokitFor([
        { method: 'GET', path: API.tag, body: { ref: 'refs/tags/4.17.0', object: { sha: TAG_OBJECT, type: 'tag' } } },
        { method: 'GET', path: API.tagObject, body: { sha: TAG_OBJECT, object: { sha: TAG_COMMIT, type: 'commit' } } },
        PUBLISHED[1],
      ])

      const result = await runPreflight({ github, owner: 'stellarwp', repo: 'plugin', version: '4.17.0' })

      assert.strictEqual(result.tagSha, TAG_COMMIT)
      assert.deepStrictEqual(requested(requests), [`GET ${API.tag}`, `GET ${API.tagObject}`, `GET ${API.releaseByTag}`])
    })

    it('refuses a tag that exists without a published release, before anything is merged', async () => {
      const { github } = await octokitFor([PUBLISHED[0]])

      await assert.rejects(
        runPreflight({ github, owner: 'stellarwp', repo: 'plugin', version: '4.17.0' }),
        /tag 4\.17\.0 already exists.*no published release.*Nothing was merged/s
      )
    })

    it('fails on an API error rather than reading it as an absent tag', async () => {
      const { github } = await octokitFor([{ method: 'GET', path: API.tag, status: 500, body: { message: 'boom' } }])

      await assert.rejects(
        runPreflight({ github, owner: 'stellarwp', repo: 'plugin', version: '4.17.0' }),
        /Reading tag 4\.17\.0 failed.*500/s
      )
    })
  })

  describe('runMerge', () => {
    it('tries both merges on temporary branches, then moves the base and develop together in one update', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith())
      const { core, outputs, summary } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      assert.deepStrictEqual(requested(requests), [
        `GET ${API.tag}`,
        `GET ${API.branch('release/M26.test')}`,
        `GET ${API.branch('main')}`,
        `GET ${API.branch('develop')}`,
        `GET ${API.file('.puprc')}`,
        `GET ${API.file('plugin.php')}`,
        `GET ${API.file('readme.txt')}`,
        // The action asks GitHub whether main already holds the release branch. It does not ask
        // whether develop holds the commit just made for main: no branch holds that commit yet.
        `GET ${API.compare(TIP.main)}`,
        // Main does not hold the release, so the action looks for the release's pull request. There
        // is none, and no rule of main requires one, so the merges are written without one.
        `GET ${API.pulls()}`,
        `GET ${API.rules()}`,
        // Each merge is made on a temporary branch at the tip that was read: nothing reaches main or
        // develop until both merges exist.
        `POST ${API.refs}`,
        `POST ${API.merges}`,
        // The merge commit is what the release is built from, and a merge can take a version line
        // from main: its version files are checked too.
        `GET ${API.file('.puprc', MERGED.main)}`,
        `GET ${API.file('plugin.php', MERGED.main)}`,
        `GET ${API.file('readme.txt', MERGED.main)}`,
        `POST ${API.refs}`,
        `POST ${API.merges}`,
        `GET ${API.repository}`,
        `POST ${API.graphql}`,
        // The temporary branches are deleted last, so the merge commits are still on a branch when
        // main and develop move.
        `DELETE ${API.ref(TEMP.main)}`,
        `DELETE ${API.ref(TEMP.develop)}`,
      ])
      assert.deepStrictEqual(
        requests.filter((request) => request.method === 'POST' && request.path === API.refs).map((request) => request.body),
        [
          { ref: `refs/heads/${TEMP.main}`, sha: TIP.main },
          { ref: `refs/heads/${TEMP.develop}`, sha: TIP.develop },
        ]
      )
      assert.deepStrictEqual(mergesAsked(requests), [
        // The tip the version check read, not the branch by name: what was checked is what is merged.
        // The message names main, the branch that the commit is for, not the temporary branch.
        { base: TEMP.main, head: TIP['release/M26.test'], commit_message: 'Merge release/M26.test into main' },
        // The commit just made for main, not main by name: develop gets exactly what is released.
        { base: TEMP.develop, head: MERGED.main, commit_message: 'Merge main back into develop (release/M26.test)' },
      ])
      // One mutation moves both branches, each from the tip that its merge was made on to its merge
      // commit. GitHub moves both or neither, and refuses the update when a branch is no longer at
      // that tip.
      assert.deepStrictEqual(movesAsked(requests), [
        [
          { name: 'refs/heads/main', beforeOid: TIP.main, afterOid: MERGED.main },
          { name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: MERGED.develop },
        ],
      ])
      assert.deepStrictEqual(outputs(), {
        branch: 'release/M26.test',
        version: '4.17.0',
        'base-branch': 'main',
        // The merge commit: what the caller checks out, builds from and tags.
        'base-sha': MERGED.main,
        'develop-branch': 'develop',
        conflict: '',
        // A first release of the version: the caller's deploy and publish have everything to do.
        'already-published': 'no',
      })
      assert.match(
        summary(),
        /^- \*\*Release 4\.17\.0:\*\* merged \[release\/M26\.test\]\(https:\/\/github\.com\/stellarwp\/plugin\/tree\/release\/M26\.test\) into \[main\]\(https:\/\/github\.com\/stellarwp\/plugin\/tree\/main\), merged \[main\]\(https:\/\/github\.com\/stellarwp\/plugin\/tree\/main\) into \[develop\]\(https:\/\/github\.com\/stellarwp\/plugin\/tree\/develop\)\.$/m
      )
    })

    it('checks, compares and merges the tip it read, so a commit pushed to the branch meanwhile is not merged', async (t) => {
      // The branch by name answers with a later commit that holds another version, as a push between
      // the tip read and the merge would leave it. Nothing the action does may reach it.
      const pushed = '9999999999999999999999999999999999999999'
      const byName = ['.puprc', 'plugin.php', 'readme.txt'].map((name) => ({
        method: 'GET',
        path: API.file(name, 'release/M26.test'),
        body: {
          type: 'file',
          path: name,
          encoding: 'base64',
          content: Buffer.from(name === '.puprc' ? JSON.stringify(PUPRC) : 'Version: 4.18.0\nStable tag: 4.18.0\n').toString('base64'),
        },
      }))
      const { github, requests } = await octokitFor(
        repositoryWith({
          tag: PUBLISHED,
          extra: [
            ...byName,
            { method: 'GET', path: API.compare(TAG_COMMIT), body: { status: 'ahead' } },
            { method: 'GET', path: API.compare(TAG_COMMIT, 'release/M26.test'), body: { status: 'diverged' } },
            { method: 'GET', path: API.branch('release/M26.test'), body: { commit: { sha: pushed } } },
          ],
        })
      )
      const { core } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      const tip = TIP['release/M26.test']
      assert.deepStrictEqual(
        requested(requests).filter((line) => line.includes('/contents/') || line.includes('/compare/')),
        [
          `GET ${API.file('.puprc', tip)}`,
          `GET ${API.file('plugin.php', tip)}`,
          `GET ${API.file('readme.txt', tip)}`,
          `GET ${API.compare(TAG_COMMIT, tip)}`,
          `GET ${API.compare(TIP.main, tip)}`,
          // The merge commit made from that tip.
          `GET ${API.file('.puprc', MERGED.main)}`,
          `GET ${API.file('plugin.php', MERGED.main)}`,
          `GET ${API.file('readme.txt', MERGED.main)}`,
        ],
        'every read names the tip, never the branch'
      )
      assert.strictEqual(mergesAsked(requests)[0].head, tip, 'the merge takes the tip that was checked')
      assert.ok(!JSON.stringify(requests).includes(pushed), 'the later commit is never read or merged')
    })

    it('merges when head is the commit the branch is at', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith())
      const { core, outputs } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv({ INPUT_HEAD: TIP['release/M26.test'] }) })

      assert.strictEqual(mergesAsked(requests).length, 2)
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
    })

    it('refuses a branch that moved after the run started, before reading a file or merging', async (t) => {
      // The run was started at `head`; a push during the wait for approval moved the branch to TIP.
      const head = '9999999999999999999999999999999999999999'
      const { github, requests } = await octokitFor(repositoryWith())
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv({ INPUT_HEAD: head }) }),
        /release\/M26\.test is at aaaa.*, not at 9999.*, the commit this run was started on.*Start the deploy again.*Nothing was merged/s
      )

      assert.deepStrictEqual(requested(requests), [`GET ${API.tag}`, `GET ${API.branch('release/M26.test')}`])
      assert.deepStrictEqual(mergesAsked(requests), [])
      assert.deepStrictEqual(outputs(), {})
    })

    it('refuses a head that is not a full commit hash before asking the API anything', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith())
      const { core } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv({ INPUT_HEAD: 'release/M26.test' }) }), /head 'release\/m26\.test' is not a full commit hash/)
      assert.deepStrictEqual(requests, [])
    })

    it('merges only into the base when develop-branch is empty, for a repository without develop', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ branches: ['release/M26.test', 'main'], merges: [MERGE.main] }))
      const { core, outputs, summary, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv({ INPUT_DEVELOP_BRANCH: '' }) })

      assert.ok(!requested(requests).some((line) => line.includes('develop')), requested(requests).join('\n'))
      assert.strictEqual(mergesAsked(requests).length, 1)
      assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/main', beforeOid: TIP.main, afterOid: MERGED.main }]])
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
      assert.strictEqual(outputs()['develop-branch'], '')
      assert.strictEqual(outputs().conflict, '')
      assert.match(logged(), /develop-branch is empty/)
      assert.match(summary(), /^- \*\*Release 4\.17\.0:\*\* merged \[release\/M26\.test\]\(.*\) into \[main\]\(.*\), no develop branch to merge back into\.$/m)
    })

    it('writes nothing on a retry after a late failure: both branches already hold the release', async (t) => {
      // The publish step tagged the first run's merge commit, so the retry finds the tag with its
      // release, and main's tip is that commit.
      const { github, requests } = await octokitFor(
        repositoryWith({
          tag: [
            { method: 'GET', path: API.tag, body: { ref: 'refs/tags/4.17.0', object: { sha: MERGED.main, type: 'commit' } } },
            PUBLISHED[1],
          ],
          // The tag and main are at the same commit, so one rule answers two questions: the tag
          // contains the branch, and main does too.
          extra: [holds(MERGED.main), holds(TIP.develop, MERGED.main)],
        }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: MERGED.main } } } : rule))
      )
      const { core, outputs, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      assert.match(logged(), /main already has release\/M26\.test: nothing to merge/)
      assert.match(logged(), /develop already has main: nothing to merge/)
      assert.strictEqual(outputs().conflict, '')
      // Nothing was merged, so the commit to publish at is the one the tag was made from: what was
      // published. Nothing else is read about main's tip.
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
      assert.ok(!requested(requests).some((line) => line.startsWith(`GET ${API.commit('')}`)), requested(requests).join('\n'))
      // The action asks whether develop holds that commit, and develop does.
      assert.ok(requested(requests).includes(`GET ${API.compare(TIP.develop, MERGED.main)}`), requested(requests).join('\n'))
      // Neither branch has anything to receive: no temporary branch is made, no merge is asked for
      // and nothing is moved. The run only reads.
      assert.deepStrictEqual(written(requests), [])
    })

    it('moves only develop on a retry that finds the release on the base and not yet on develop', async (t) => {
      // The state that an earlier version of the action left after a conflict on develop: the
      // release is on main, published or not, and develop does not have it.
      const { github, requests } = await octokitFor(
        repositoryWith({
          merges: [MERGE.develop],
          extra: [
            holds(MERGED.main),
            commit(MERGED.main, [TIP.main, TIP['release/M26.test']]),
            { method: 'GET', path: API.compare(TIP.develop, MERGED.main), body: { status: 'diverged' } },
          ],
        }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: MERGED.main } } } : rule))
      )
      const { core, outputs, summary } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: MERGED.develop }]])
      // One temporary branch, for the one merge there is to make.
      assert.deepStrictEqual(written(requests), [`POST ${API.refs}`, `POST ${API.merges}`, `POST ${API.graphql}`, `DELETE ${API.ref(TEMP.develop)}`])
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
      assert.match(summary(), /\[main\]\(.*\) already had \[release\/M26\.test\]\(.*\), merged \[main\]\(.*\) into \[develop\]\(.*\)\.$/m)
    })

    it('goes on with an unpublished retry whose base tip is the commit that merged the branch', async (t) => {
      // The publish step failed after the deploy, so there is no tag, and main's tip is still the
      // first run's merge commit, whose second parent is the branch's tip: the retry publishes it.
      const { github, requests } = await octokitFor(
        repositoryWith({
          extra: [holds(MERGED.main), commit(MERGED.main, [TIP.main, TIP['release/M26.test']]), holds(TIP.develop, MERGED.main)],
        }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: MERGED.main } } } : rule))
      )
      const { core, outputs } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      // The action finds that main holds the branch, checks that the tip it read is the commit that
      // merged the branch and holds the version, then asks about develop. It does not read main
      // again.
      assert.deepStrictEqual(requested(requests).slice(-6), [
        `GET ${API.compare(MERGED.main)}`,
        `GET ${API.commit(MERGED.main)}`,
        `GET ${API.file('.puprc', MERGED.main)}`,
        `GET ${API.file('plugin.php', MERGED.main)}`,
        `GET ${API.file('readme.txt', MERGED.main)}`,
        `GET ${API.compare(TIP.develop, MERGED.main)}`,
      ])
      assert.deepStrictEqual(written(requests), [])
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
    })

    it('goes on with an unpublished retry whose base was fast-forwarded to the release branch', async (t) => {
      // What a merge by hand leaves when the branch already contains main, as a hotfix cut from
      // main does: git moves main to the branch's tip with no merge commit. That tip holds nothing
      // but the release, so the retry builds it, and no commit is read to look for a merge.
      const tip = TIP['release/M26.test']
      const { github, requests } = await octokitFor(
        repositoryWith({
          extra: [{ method: 'GET', path: API.compare(tip), body: { status: 'identical' } }, holds(TIP.develop)],
        }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: tip } } } : rule))
      )
      const { core, outputs, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      assert.match(logged(), /main already has release\/M26\.test: nothing to merge/)
      assert.strictEqual(outputs()['base-sha'], tip)
      assert.ok(!requested(requests).some((line) => line.startsWith(`GET ${API.commit('')}`)), requested(requests).join('\n'))
      assert.deepStrictEqual(written(requests), [])
    })

    it('refuses an unpublished retry once the base has moved on, bump or not, so other changes are not published under this version', async (t) => {
      // 4.17.0 reached the deploy but its publish failed, and main moved on since: another release
      // was merged, or a commit was pushed straight to main. The caller's deploy would skip the
      // tag it finds and zip the current trunk, and its publish would tag main's tip: those
      // changes under 4.17.0. The version is not what decides it, so a tip holding 4.17.0 is
      // refused too.
      //
      // The last two cases have the branch's tip as their first parent. One is a commit pushed on
      // top of a base that was fast-forwarded to the release branch. The other is a merge made on
      // top of that base. Neither is the commit that merged the branch.
      const later = '9999999999999999999999999999999999999999'
      const other = '8888888888888888888888888888888888888888'
      for (const parents of [[MERGED.main, other], [MERGED.main], [TIP['release/M26.test']], [TIP['release/M26.test'], other]]) {
        const { github, requests } = await octokitFor(
          repositoryWith({
            extra: [holds(later), commit(later, parents)],
          }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: later } } } : rule))
        )
        const { core, outputs } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          /main already had release\/M26\.test and has moved on since: its tip 9999999999999999999999999999999999999999 is not the commit that merged release\/M26\.test.*finish it by hand at the commit that merged release\/M26\.test into main.*Nothing was merged/s,
          `parents ${parents.join(' ')}`
        )

        // The run is refused before the action asks about develop. Nothing is written and no
        // output is set.
        assert.deepStrictEqual(written(requests), [])
        assert.deepStrictEqual(outputs(), {})
      }
    })

    it('fails with neither branch moved when the merge endpoint answers that a temporary branch already has what is merged', async (t) => {
      // The action only asks for a merge after it knows that the tip does not hold the head: the
      // comparison said so, or the head is the merge commit that this run has just made. A 204
      // then means that someone else moved the temporary branch to a commit that holds the head.
      // Read as nothing to merge, it would leave develop out of the update while main moves.
      for (const [into, answers, madeBeforeFailing] of [
        ['main', [MERGE.done], [`POST ${API.refs}`, `POST ${API.merges}`, `DELETE ${API.ref(TEMP.main)}`]],
        ['develop', [MERGE.main, MERGE.done], TEMP_ONLY],
      ]) {
        const { github, requests } = await octokitFor(repositoryWith({ merges: answers }))
        const { core, outputs, logged } = await coreWithOutputs(t)
        const label = into === 'main' ? 'release/M26\\.test' : 'main'

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          new RegExp(
            `GitHub answered that the temporary branch release-merge/77-1/${into} already has ${label}, but ${into} did not have it at ` +
              `${TIP[into].slice(0, 7)}, the commit that ${into} was read at: the temporary branch received a commit after this step ` +
              'created it\\. Nothing was merged: main and develop are as they were\\. Run this step again\\.'
          ),
          into
        )

        // No branch is moved, not even main when its merge was made, and every temporary branch is
        // deleted. The log does not say that the branch already had the merge.
        assert.deepStrictEqual(movesAsked(requests), [], into)
        assert.deepStrictEqual(written(requests), madeBeforeFailing, into)
        assert.doesNotMatch(logged(), /nothing to merge/, into)
        assert.deepStrictEqual(outputs(), {}, into)
      }
    })

    it('sets no output when the step fails after the merges, so a caller reading published under continue-on-error skips its writes', async (t) => {
      // The job summary is the last write before the outputs; a summary that fails fails the step
      // with every output still empty, so `already-published == 'no'` is false for a caller that kept going.
      const { github } = await octokitFor(repositoryWith())
      const { core, outputs } = await coreWithOutputs(t)
      const failing = { ...core, summary: { addRaw: () => ({ write: async () => { throw new Error('summary write failed') } }) } }

      await assert.rejects(runMerge({ github, core: failing, env: mergeEnv() }), /summary write failed/)
      assert.deepStrictEqual(outputs(), {})
    })

    it('builds a published retry from the tagged commit, so the base moving on changes nothing', async (t) => {
      // 4.17.0 was published, then 4.18.0: main's tip is 4.18.0's merge commit. The retry is a
      // no-op that rebuilds what was published, the commit the tag points at; deploy and publish
      // skip what they find.
      const later = '9999999999999999999999999999999999999999'
      const { github, requests } = await octokitFor(
        repositoryWith({
          tag: PUBLISHED,
          extra: [holds(TAG_COMMIT), holds(later), holds(TIP.develop, TAG_COMMIT)],
        }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: later } } } : rule))
      )
      const { core, outputs, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      assert.strictEqual(outputs()['base-sha'], TAG_COMMIT)
      // What a caller reads to skip the writes its deploy would repeat: the site's zip, a version
      // stored on the site, anything that is not idempotent.
      assert.strictEqual(outputs()['already-published'], 'yes')
      assert.ok(requested(requests).includes(`GET ${API.compare(TIP.develop, TAG_COMMIT)}`), 'develop is asked about the published commit')
      assert.deepStrictEqual(written(requests), [])
      assert.match(logged(), /main already has release\/M26\.test.*4\.17\.0 builds at ffffffffffffffffffffffffffffffffffffffff, the commit it was published from/s)
      assert.ok(!requested(requests).includes(`GET ${API.commit(later)}`), 'nothing is read about the tip')
    })

    it('says so when the release is already published from this branch, so the publish has nothing to do', async (t) => {
      const { github, requests } = await octokitFor(
        repositoryWith({
          tag: PUBLISHED,
          extra: [{ method: 'GET', path: API.compare(TAG_COMMIT), body: { status: 'ahead' } }],
        })
      )
      const { core, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      assert.match(logged(), /4\.17\.0 is already published \(.*releases\/tag\/4\.17\.0\) from release\/M26\.test: nothing to publish again/)
      assert.ok(requested(requests).includes(`GET ${API.compare(TAG_COMMIT)}`), requested(requests).join('\n'))
      assert.strictEqual(mergesAsked(requests).length, 2)
    })

    it('refuses a published version whose tag does not contain the branch: the branch was not bumped', async (t) => {
      // 4.17.0 was released from main before this branch was cut, and the branch still says 4.17.0.
      const { github, requests } = await octokitFor(
        repositoryWith({
          tag: PUBLISHED,
          extra: [{ method: 'GET', path: API.compare(TAG_COMMIT), body: { status: 'diverged' } }],
        })
      )
      const { core } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /tag 4\.17\.0 already exists and does not contain release\/M26\.test.*new version.*Nothing was merged/s
      )

      assert.deepStrictEqual(mergesAsked(requests), [])
    })

    it('prints the MERGE_CONFLICT marker and writes nothing when the release conflicts with the base', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ merges: [MERGE.conflict] }))
      const { core, outputs, logged } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /release\/M26\.test into main stopped on a conflict\. Merge release\/M26\.test into main by hand, then main into develop, resolve the conflict and push both branches\. If GitHub then deletes release\/M26\.test, because its pull request is marked as merged, restore the branch on the pull request\. Then run this step again: it finds the merges done and goes on with the release\. Nothing was merged: main and develop are as they were\./
      )

      // The marker opens a line of its own: that is what the dashboard's detector anchors on. The
      // instruction is the order of a release merged by hand: the release branch into main, then
      // main into develop. It also says to restore the release branch when GitHub deletes it, which
      // a repository that deletes the branch of a merged pull request does after the merge by hand.
      assert.match(
        logged(),
        /^MERGE_CONFLICT: merging release\/M26\.test into main conflicted\. Merge release\/M26\.test into main by hand, then main into develop, resolve the conflict and push both branches\. If GitHub then deletes release\/M26\.test, because its pull request is marked as merged, restore the branch on the pull request\. Then run this step again: it finds the merges done and goes on with the release\. Nothing was merged: main and develop are as they were\.$/m
      )
      assert.strictEqual(outputs().conflict, 'main')
      // The merge into develop was never tried, and the one temporary branch was deleted.
      assert.deepStrictEqual(written(requests), [`POST ${API.refs}`, `POST ${API.merges}`, `DELETE ${API.ref(TEMP.main)}`])
    })

    it('leaves the base as it was when the merge back into develop conflicts, and names develop', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ merges: [MERGE.main, MERGE.conflict] }))
      const { core, outputs, logged } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /main into develop stopped on a conflict\. Merge release\/M26\.test into main by hand, then main into develop, resolve the conflict and push both branches\. If GitHub then deletes release\/M26\.test, because its pull request is marked as merged, restore the branch on the pull request\. Then run this step again: it finds the merges done and goes on with the release\. Nothing was merged: main and develop are as they were\./
      )

      // The instruction is the same as for a conflict on main: the release branch into main first,
      // then main into develop. The merge of main into develop shows every conflict, also one with
      // a commit that only main has.
      assert.match(
        logged(),
        /^MERGE_CONFLICT: merging main into develop conflicted\. Merge release\/M26\.test into main by hand, then main into develop, resolve the conflict and push both branches\. If GitHub then deletes release\/M26\.test, because its pull request is marked as merged, restore the branch on the pull request\. Then run this step again: it finds the merges done and goes on with the release\. Nothing was merged: main and develop are as they were\.$/m
      )
      assert.strictEqual(outputs().conflict, 'develop')
      // The merge for main was made on its temporary branch only. The action never asks GitHub to
      // move main, so main does not hold the release while develop waits for a person.
      assert.deepStrictEqual(written(requests), TEMP_ONLY)
      assert.deepStrictEqual(movesAsked(requests), [])
      assert.ok(!requested(requests).includes(`GET ${API.repository}`), requested(requests).join('\n'))
    })

    it('names only the base, in the instruction and as unchanged, when there is no develop branch', async (t) => {
      const { github } = await octokitFor(repositoryWith({ branches: ['release/M26.test', 'main'], merges: [MERGE.conflict] }))
      const { core, logged } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv({ INPUT_DEVELOP_BRANCH: '' }) }), /Nothing was merged: main is as it was\./)
      assert.match(
        logged(),
        /^MERGE_CONFLICT: merging release\/M26\.test into main conflicted\. Merge release\/M26\.test into main by hand, resolve the conflict and push\. If GitHub then deletes release\/M26\.test, because its pull request is marked as merged, restore the branch on the pull request\. Then run this step again: it finds the merge done and goes on with the release\. Nothing was merged: main is as it was\.$/m
      )
      assert.doesNotMatch(logged(), /develop/)
    })

    it('fails without the marker when GitHub refuses a merge for any other reason', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ merges: [MERGE.moved] }))
      const { core, outputs, logged } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /Merging release\/M26\.test into main failed \(HTTP 409\): Base branch was modified.*Nothing was merged: main and develop are as they were\./s
      )

      assert.doesNotMatch(logged(), /MERGE_CONFLICT/)
      assert.strictEqual(outputs().conflict, undefined)
      assert.deepStrictEqual(written(requests).at(-1), `DELETE ${API.ref(TEMP.main)}`)
    })

    it('fails with neither branch moved when a merge was made on a commit that is not the tip that was read', async (t) => {
      // The merge is asked for by the name of the temporary branch. Someone else pushed a commit to
      // that branch after the action created it, so GitHub made the merge on their commit. Moving
      // the branch to that merge commit would be a fast-forward, and GitHub would accept it.
      const intruder = '9999999999999999999999999999999999999999'
      const onMain = { status: 201, body: mergeCommit(MERGED.main, [intruder, TIP['release/M26.test']]) }
      const onDevelop = { status: 201, body: mergeCommit(MERGED.develop, [intruder, MERGED.main]) }

      for (const [into, answers, madeBeforeFailing] of [
        ['main', [onMain], [`POST ${API.refs}`, `POST ${API.merges}`, `DELETE ${API.ref(TEMP.main)}`]],
        ['develop', [MERGE.main, onDevelop], TEMP_ONLY],
      ]) {
        const { github, requests } = await octokitFor(repositoryWith({ merges: answers }))
        const { core, outputs, logged } = await coreWithOutputs(t)
        const label = into === 'main' ? 'release/M26\\.test' : 'main'

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          new RegExp(
            `The merge of ${label} into ${into} was made on 9999999, not on ${TIP[into].slice(0, 7)}, the commit that ${into} was read at: ` +
              `the temporary branch release-merge/77-1/${into} received a commit after this step created it\\. ` +
              'Nothing was merged: main and develop are as they were\\. Run this step again\\.'
          ),
          into
        )

        // No branch is moved, and every temporary branch is deleted.
        assert.deepStrictEqual(movesAsked(requests), [], into)
        assert.deepStrictEqual(written(requests), madeBeforeFailing, into)
        assert.doesNotMatch(logged(), /MERGE_CONFLICT/, into)
        assert.strictEqual(outputs().conflict, undefined, into)
      }
    })

    it('fails with neither branch moved when the answer to a merge does not name the commit that it was made on', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ merges: [{ status: 201, body: { sha: MERGED.main } }] }))
      const { core } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /GitHub's answer to the merge of release\/M26\.test into main does not name the commit that the merge was made on, so this step cannot confirm that it was made on bbbbbbb, the commit that main was read at\. Nothing was merged: main and develop are as they were\. Run this step again\./
      )

      assert.deepStrictEqual(movesAsked(requests), [])
      assert.deepStrictEqual(written(requests), [`POST ${API.refs}`, `POST ${API.merges}`, `DELETE ${API.ref(TEMP.main)}`])
    })

    it('fails with neither branch moved, naming the branch that received a commit, and says to run again', async (t) => {
      // A commit reached main after its tip was read. The merge commit was made on the old tip, so
      // GitHub refuses the update for main, and the update for develop with it. GitHub's answer
      // names no branch and no reason, so the action reads both branches again to say which one moved.
      const later = '9999999999999999999999999999999999999999'
      const { github, requests } = await octokitFor(
        readAgain(
          repositoryWith({
            move: MOVE.moved,
            // The commit that reached main does not hold the merge commit, which is on the temporary
            // branch only: the update was not applied.
            extra: [{ method: 'GET', path: API.compare(later, MERGED.main), body: { status: 'diverged' } }],
          }),
          { main: later }
        )
      )
      const { core, outputs, logged } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /^Error: main \(at 9999999, the merge was made on bbbbbbb\) received a commit while the merges were being made, so GitHub moved neither branch \(Something went wrong while executing your query.*when reporting this issue\)\. Nothing was merged\. Run this step again\.$/
      )

      // Not a conflict for a person to resolve: no marker, so the dashboard shows a failure to retry.
      assert.doesNotMatch(logged(), /MERGE_CONFLICT/)
      assert.deepStrictEqual(outputs(), {})
      assert.strictEqual(movesAsked(requests).length, 1, 'the update is asked for once, not again')
      assert.deepStrictEqual(requested(requests).slice(-6), [
        `POST ${API.graphql}`,
        `GET ${API.branch('main')}`,
        `GET ${API.compare(later, MERGED.main)}`,
        `GET ${API.branch('develop')}`,
        `DELETE ${API.ref(TEMP.main)}`,
        `DELETE ${API.ref(TEMP.develop)}`,
      ])
    })

    it('says to change the rule, not to run again, when GitHub does not move the branches and neither received a commit', async (t) => {
      // A rule restricts who updates the base. The merges are made on the temporary branches, so
      // the rule refuses the update, not the merges. Running the step again would get the same answer.
      const { github, requests } = await octokitFor(repositoryWith({ move: MOVE.restricted }))
      const { core, outputs, logged } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /^Error: GitHub did not move main and develop together: Branch 'refs\/heads\/main' is protected: Cannot update this protected ref\. Nothing was merged: main and develop are as they were\. No commit reached them while the merges were being made: when the answer names a rule or a permission, change that before running this step again\.$/
      )

      assert.doesNotMatch(logged(), /MERGE_CONFLICT/)
      assert.deepStrictEqual(outputs(), {})
      assert.deepStrictEqual(written(requests).slice(-2), [`DELETE ${API.ref(TEMP.main)}`, `DELETE ${API.ref(TEMP.develop)}`])
    })

    it('goes on with a warning when the request for the update failed and the branches hold their merge commits', async (t) => {
      // The connection dropped after GitHub applied the update. The action reads both branches
      // again and finds them at their merge commits: the release is merged, and the caller builds it.
      const { github, requests } = await octokitFor(
        readAgain(repositoryWith({ move: MOVE.unanswered }), { main: MERGED.main, develop: MERGED.develop })
      )
      const { core, outputs, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      assert.match(
        logged(),
        /::warning::Moving main and develop together failed \(HTTP 502: Server Error\), but the update was applied: main and develop hold their merge commits\./
      )
      assert.strictEqual(movesAsked(requests).length, 1)
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
      assert.strictEqual(outputs().conflict, '')
      assert.deepStrictEqual(written(requests).slice(-2), [`DELETE ${API.ref(TEMP.main)}`, `DELETE ${API.ref(TEMP.develop)}`])
    })

    it('takes the update as applied when the branch received a commit on top of its merge commit', async (t) => {
      // The update moved main to its merge commit, the answer was lost, and a commit reached main
      // before the action read it again. Main's tip is neither the old tip nor the merge commit, and
      // it descends from the merge commit: the release is on main. "Nothing was merged" would be
      // false. A retry would then find that main moved on, and ask a person to finish the release
      // by hand.
      const later = '9999999999999999999999999999999999999999'
      const { github, requests } = await octokitFor(
        readAgain(
          repositoryWith({
            branches: ['release/M26.test', 'main'],
            merges: [MERGE.main],
            move: MOVE.unanswered,
            extra: [holds(later, MERGED.main)],
          }),
          { main: later }
        )
      )
      const { core, outputs, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv({ INPUT_DEVELOP_BRANCH: '' }) })

      assert.match(logged(), /::warning::Moving main failed \(HTTP 502: Server Error\), but the update was applied: main holds its merge commit\./)
      // base-sha is the merge commit, not main's tip: the caller builds the release without the
      // later commit.
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
      assert.deepStrictEqual(requested(requests).slice(-4), [
        `POST ${API.graphql}`,
        `GET ${API.branch('main')}`,
        `GET ${API.compare(later, MERGED.main)}`,
        `DELETE ${API.ref(TEMP.main)}`,
      ])
    })

    it('takes the update as applied when both branches received a commit after it', async (t) => {
      const later = '9999999999999999999999999999999999999999'
      const other = '8888888888888888888888888888888888888888'
      const { github } = await octokitFor(
        readAgain(
          repositoryWith({ move: MOVE.unanswered, extra: [holds(later, MERGED.main), holds(other, MERGED.develop)] }),
          { main: later, develop: other }
        )
      )
      const { core, outputs, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      assert.match(logged(), /::warning::Moving main and develop together failed \(HTTP 502: Server Error\), but the update was applied: main and develop hold their merge commits\./)
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
    })

    it('does not say nothing was merged when a moved branch cannot be compared with its merge commit', async (t) => {
      // The update got no answer, and main is at another commit. The comparison that would tell
      // whether that commit holds the merge commit fails, so the update may or may not have been
      // applied.
      const later = '9999999999999999999999999999999999999999'
      const { github } = await octokitFor(
        readAgain(
          repositoryWith({
            branches: ['release/M26.test', 'main'],
            merges: [MERGE.main],
            move: MOVE.unanswered,
            extra: [{ method: 'GET', path: API.compare(later, MERGED.main), status: 500, body: { message: 'boom' } }],
          }),
          { main: later }
        )
      )
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv({ INPUT_DEVELOP_BRANCH: '' }) }), (error) => {
        assert.match(
          error.message,
          /^Moving main failed \(HTTP 502: Server Error\), and what the branches hold now could not be confirmed: main is at 9999999, which could not be compared with its merge commit\. Check them before running this step again\.$/
        )
        assert.doesNotMatch(error.message, /Nothing was merged/)

        return true
      })
      assert.deepStrictEqual(outputs(), {})
    })

    it('says nothing was merged when the request for the update failed and the branch is where it was', async (t) => {
      const { github } = await octokitFor(
        repositoryWith({ branches: ['release/M26.test', 'main'], merges: [MERGE.main], move: MOVE.unanswered })
      )
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv({ INPUT_DEVELOP_BRANCH: '' }) }),
        /^Error: GitHub did not move main: HTTP 502: Server Error\. Nothing was merged: main is as it was\. No commit reached it while the merges were being made/
      )
      assert.deepStrictEqual(outputs(), {})
    })

    it('says what each branch holds, and not that nothing was merged, when a failed update cannot be confirmed', async (t) => {
      // The update got no answer, and develop cannot be read afterwards. Main holds the release,
      // and the state of develop is unknown. The message must not say that the release was merged,
      // nor that it was not.
      const { github } = await octokitFor(
        readAgain(repositoryWith({ move: MOVE.unanswered }), { main: MERGED.main, develop: { status: 500, body: { message: 'boom' } } })
      )
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
        assert.match(
          error.message,
          /^Moving main and develop together failed \(HTTP 502: Server Error\), and what the branches hold now could not be confirmed: main holds its merge commit, develop could not be read\. Check them before running this step again\.$/
        )
        assert.doesNotMatch(error.message, /Nothing was merged/)

        return true
      })
      assert.deepStrictEqual(outputs(), {})
    })

    it('fails before the update when the repository cannot be read, with both temporary branches deleted', async (t) => {
      const { github, requests } = await octokitFor(
        repositoryWith().map((rule) => (rule.path === API.repository ? { ...rule, status: 500, body: { message: 'boom' } } : rule))
      )
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /Reading stellarwp\/plugin failed \(HTTP 500\): boom\. Nothing was merged: main and develop are as they were\./
      )

      // Both merges were made on the temporary branches only, and no update is asked for.
      assert.deepStrictEqual(written(requests), TEMP_ONLY)
      assert.deepStrictEqual(movesAsked(requests), [])
      assert.deepStrictEqual(outputs(), {})
    })

    it('fails before any merge when the temporary branch cannot be created, naming the token, the rules and a branch named release-merge', async (t) => {
      // GitHub gives this answer when a ruleset restricts who creates branches, and also when the
      // repository has a branch named release-merge. The message gives both causes.
      const { github, requests } = await octokitFor(
        repositoryWith({ tempBranch: { status: 422, body: { message: 'Reference update failed' } } })
      )
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /Creating the temporary branch release-merge\/77-1\/main failed \(HTTP 422\): Reference update failed\. Each merge is tried on a temporary branch first, so the token and the repository's rules have to allow creating and deleting it, and the repository cannot have a branch named release-merge\. Nothing was merged: main and develop are as they were\./
      )

      // Nothing was created, so there is nothing to merge on and nothing to delete.
      assert.deepStrictEqual(written(requests), [`POST ${API.refs}`])
      assert.deepStrictEqual(outputs(), {})
    })

    it('says to run the step again, not to delete the branch or change the token, when a temporary branch of that name already exists', async (t) => {
      // The name carries the run id and the attempt, so a branch that an earlier run left never has
      // it. The name exists when another step of the same attempt created the branch, or when a
      // person or another workflow did. Here GitHub refuses the second temporary branch. The first
      // one holds the merge commit for main by then, and the action deletes it.
      const { github, requests } = await octokitFor(
        repositoryWith({
          tempBranch: { responses: [{ status: 201, body: {} }, { status: 422, body: { message: 'Reference already exists' } }] },
        })
      )
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
        assert.match(
          error.message,
          /^Creating the temporary branch release-merge\/77-1\/develop failed \(HTTP 422\): Reference already exists\. A branch of that name already exists, and this step did not create it\. Run this step again: the next run uses another name\. Nothing was merged: main and develop are as they were\.$/
        )
        assert.doesNotMatch(error.message, /token|delete/)

        return true
      })

      assert.deepStrictEqual(written(requests), [`POST ${API.refs}`, `POST ${API.merges}`, `POST ${API.refs}`, `DELETE ${API.ref(TEMP.main)}`])
      assert.deepStrictEqual(movesAsked(requests), [])
      assert.deepStrictEqual(outputs(), {})
    })

    it('warns and still succeeds when a temporary branch cannot be deleted after the branches moved', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ cleanup: { status: 500, body: { message: 'boom' } } }))
      const { core, outputs, logged } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      // Both deletions are tried, and the release is merged whatever they answer.
      assert.match(logged(), /::warning::.*temporary branch release-merge\/77-1\/main.*boom.*Delete it by hand/)
      assert.match(logged(), /::warning::.*temporary branch release-merge\/77-1\/develop/)
      assert.strictEqual(movesAsked(requests).length, 1)
      assert.strictEqual(outputs()['base-sha'], MERGED.main)
    })

    it('refuses a version the branch does not hold, naming the file, before merging anything', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith())
      const { core } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv({ INPUT_VERSION: '4.18.0' }) }),
        /release\/M26\.test holds 4\.17\.0 in plugin\.php, not 4\.18\.0.*prepared with.*Nothing was merged/s
      )

      assert.deepStrictEqual(mergesAsked(requests), [])
    })

    it('checks every version file .puprc lists, so a half-prepared branch is refused too', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ files: { 'readme.txt': 'Stable tag: 4.16.0\n' } }))
      const { core } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /release\/M26\.test holds 4\.16\.0 in readme\.txt, not 4\.17\.0/)
      assert.deepStrictEqual(mergesAsked(requests), [])
    })

    it("reads the version files at the release branch's tip, not from the base", async (t) => {
      const { github, requests } = await octokitFor(repositoryWith())
      const { core } = await coreWithOutputs(t)

      await runMerge({ github, core, env: mergeEnv() })

      // The release branch's tip first, then the merge commit made from it. main is never read by
      // name.
      const reads = requests.filter((request) => request.path.startsWith(`${REPO}/contents/`))
      assert.deepStrictEqual(
        reads.map((request) => request.path.slice(request.path.indexOf('?ref=') + 5)),
        [...Array(3).fill(TIP['release/M26.test']), ...Array(3).fill(MERGED.main)]
      )
    })

    it('refuses a merge that takes another version from the base, before moving a branch', async (t) => {
      // The release branch holds 4.17.0, but main changed plugin.php to 4.18.0 since the branch
      // was prepared, and the release did not touch that line: the merge takes main's value.
      const { github, requests } = await octokitFor(
        repositoryWith({ extra: files({ 'plugin.php': 'Version: 4.18.0\n' }, MERGED.main) })
      )
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
        assert.strictEqual(
          error.message,
          'The merge of release/M26.test into main holds 4.18.0 in plugin.php, not 4.17.0. main changed the version after ' +
            'release/M26.test was prepared, and the merge takes its value. Merge main into release/M26.test, prepare the ' +
            'version 4.17.0 again, then start the deploy again. Nothing was merged: main and develop are as they were.'
        )

        return true
      })
      assert.deepStrictEqual(movesAsked(requests), [])
      assert.deepStrictEqual(outputs(), {})
    })

    it('refuses an unpublished retry whose commit to build holds another version', async (t) => {
      // main's tip is the first run's merge commit, but that merge took main's version: the retry
      // would build 4.18.0 under 4.17.0.
      const { github, requests } = await octokitFor(
        repositoryWith({
          extra: [
            holds(MERGED.main),
            commit(MERGED.main, [TIP.main, TIP['release/M26.test']]),
            holds(TIP.develop, MERGED.main),
            ...files({ 'plugin.php': 'Version: 4.18.0\n' }, MERGED.main),
          ],
        }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: MERGED.main } } } : rule))
      )
      const { core, outputs } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
        assert.strictEqual(
          error.message,
          'ddddddd, the commit that merged release/M26.test into main, holds 4.18.0 in plugin.php, not 4.17.0. A build from it ' +
            'would publish 4.18.0 under 4.17.0. Finish the release by hand, or release another version. ' +
            'Nothing was merged: main and develop are as they were.'
        )

        return true
      })
      assert.deepStrictEqual(written(requests), [])
      assert.deepStrictEqual(outputs(), {})
    })

    it('refuses a branch whose version file does not match the .puprc regex', async (t) => {
      const { github } = await octokitFor(repositoryWith({ files: { 'readme.txt': 'No stable tag here\n' } }))
      const { core } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /readme\.txt on release\/M26\.test holds no version.*\(Stable tag: \)\(\.\+\)/s
      )
    })

    it('names the file when the .puprc regex is not one JavaScript accepts', async (t) => {
      const puprc = { paths: { versions: [{ file: 'plugin.php', regex: '(Version: )(?<' }] } }
      const { github, requests } = await octokitFor(repositoryWith({ files: { '.puprc': JSON.stringify(puprc) } }))
      const { core } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /regex \.puprc gives for plugin\.php \(\(Version: \)\(\?<\) is not one JavaScript accepts.*Nothing was merged/s
      )
      assert.deepStrictEqual(mergesAsked(requests), [])
    })

    it('refuses a branch whose version file is missing, naming it', async (t) => {
      const { github } = await octokitFor(repositoryWith({ files: { 'readme.txt': null } }))
      const { core } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /readme\.txt, which \.puprc lists under paths\.versions, is not on release\/M26\.test/
      )
    })

    it('refuses a branch without a .puprc, since the version it holds cannot be read', async (t) => {
      const { github } = await octokitFor(repositoryWith({ files: { '.puprc': null } }))
      const { core } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /No \.puprc on the branch.*Nothing was merged/s)
    })

    it('refuses a branch the repository does not have, before reading a file or merging', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ branches: ['main', 'develop'] }))
      const { core } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv() }),
        /'release\/M26\.test' is not a branch of stellarwp\/plugin\. Nothing was merged/
      )

      assert.deepStrictEqual(requested(requests), [`GET ${API.tag}`, `GET ${API.branch('release/M26.test')}`])
    })

    it('refuses a tag without a release before reading any branch', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith({ tag: [PUBLISHED[0]] }))
      const { core } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /no published release/)

      assert.deepStrictEqual(requested(requests), [`GET ${API.tag}`, `GET ${API.releaseByTag}`])
    })

    it('refuses the same branch twice, which would merge a branch into itself, before asking the API anything', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith())
      const { core } = await coreWithOutputs(t)

      await assert.rejects(
        runMerge({ github, core, env: mergeEnv({ INPUT_DEVELOP_BRANCH: 'main' }) }),
        /base-branch and develop-branch are both 'main'/
      )
      await assert.rejects(runMerge({ github, core, env: mergeEnv({ INPUT_BRANCH: 'develop' }) }), /'develop' is also the develop branch/)
      assert.deepStrictEqual(requests, [])
    })

    it('fails when GITHUB_REPOSITORY is missing, since it does not know whose branches to merge', async (t) => {
      const { github, requests } = await octokitFor(repositoryWith())
      const { core } = await coreWithOutputs(t)

      await assert.rejects(runMerge({ github, core, env: mergeEnv({ GITHUB_REPOSITORY: '' }) }), /GITHUB_REPOSITORY is not set/)
      assert.deepStrictEqual(requests, [])
    })

    describe('with a pull request from the release branch into the base', () => {
      /** The merge of the pull request's merge commit into develop, made after the pull request is merged. */
      const DEVELOP_AFTER_PULL = '3333333333333333333333333333333333333333'
      const MERGE_AFTER_PULL = { status: 201, body: mergeCommit(DEVELOP_AFTER_PULL, [TIP.develop, PULL_MERGED]) }

      /** The rules of a repository whose release branch has an open pull request into main. */
      function withPull({ answer = PULL_MERGE.done, merges: answers = [MERGE.main, MERGE.develop, MERGE_AFTER_PULL], ...options } = {}) {
        // After the merge, main is read again, at the pull request's merge commit.
        return readAgain(repositoryWith({
          pulls: [pull()],
          merges: answers,
          ...options,
          extra: [
            pullMerge(answer),
            { method: 'DELETE', path: API.ref(TEMP_AFTER_PULL), status: 204 },
            ...(options.extra ?? []),
            // Once merged, the pull request is read again, and so is its merge commit: made on
            // main's tip, from the release branch's tip.
            { method: 'GET', path: API.pull(PULL_NUMBER), body: pull({ state: 'closed', merged: true, merge_commit_sha: PULL_MERGED }) },
            commit(PULL_MERGED, [TIP.main, TIP['release/M26.test']]),
          ],
        }), { main: PULL_MERGED })
      }

      it('merges the pull request at the tip it read, then merges that merge commit into develop and moves only develop', async (t) => {
        const { github, requests } = await octokitFor(withPull())
        const { core, outputs, summary } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv() })

        // Both merges are tried on temporary branches first. The pull request is merged only after
        // both passed, and its merge commit, not the trial one, is what develop receives.
        assert.deepStrictEqual(written(requests), [
          `POST ${API.refs}`,
          `POST ${API.merges}`,
          `POST ${API.refs}`,
          `POST ${API.merges}`,
          `PUT ${API.pullMerge(PULL_NUMBER)}`,
          `POST ${API.refs}`,
          `POST ${API.merges}`,
          `POST ${API.graphql}`,
          `DELETE ${API.ref(TEMP.main)}`,
          `DELETE ${API.ref(TEMP.develop)}`,
          `DELETE ${API.ref(TEMP_AFTER_PULL)}`,
        ])
        // A merge commit, never a squash or a rebase, and only while the pull request is still at
        // the commit that was checked.
        assert.deepStrictEqual(
          requests.find((request) => request.method === 'PUT').body,
          { merge_method: 'merge', sha: TIP['release/M26.test'] }
        )
        assert.deepStrictEqual(mergesAsked(requests)[2], {
          base: TEMP_AFTER_PULL,
          head: PULL_MERGED,
          commit_message: 'Merge main back into develop (release/M26.test)',
        })
        // GitHub moves main when it merges the pull request, so the update names develop alone.
        assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: DEVELOP_AFTER_PULL }]])
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        assert.strictEqual(outputs().conflict, '')
        // The pull request decides: the rules of main are not read.
        assert.ok(!requested(requests).includes(`GET ${API.rules()}`), requested(requests).join('\n'))
        assert.match(
          summary(),
          /^- \*\*Release 4\.17\.0:\*\* merged \[release\/M26\.test\]\(.*\) into \[main\]\(.*\) through \[pull request #42\]\(https:\/\/github\.com\/stellarwp\/plugin\/pull\/42\), merged \[main\]\(.*\) into \[develop\]\(.*\)\.$/m
        )
      })

      it('only merges the pull request when develop-branch is empty', async (t) => {
        const { github, requests } = await octokitFor(withPull({ branches: ['release/M26.test', 'main'], merges: [MERGE.main] }))
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv({ INPUT_DEVELOP_BRANCH: '' }) })

        assert.deepStrictEqual(written(requests), [
          `POST ${API.refs}`,
          `POST ${API.merges}`,
          `PUT ${API.pullMerge(PULL_NUMBER)}`,
          `DELETE ${API.ref(TEMP.main)}`,
        ])
        assert.deepStrictEqual(movesAsked(requests), [])
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
      })

      it('prints the MERGE_CONFLICT marker and leaves the pull request open when the release conflicts with the base', async (t) => {
        const { github, requests } = await octokitFor(withPull({ merges: [MERGE.conflict] }))
        const { core, outputs, logged } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /release\/M26\.test into main stopped on a conflict/)

        // The conflict is resolved on the release branch, the way a pull request's conflict is: the
        // base may only take changes through the pull request.
        assert.match(
          logged(),
          /^MERGE_CONFLICT: merging release\/M26\.test into main conflicted\. Merge main into release\/M26\.test, resolve the conflict and push release\/M26\.test, so pull request #42 \(https:\/\/github\.com\/stellarwp\/plugin\/pull\/42\) can be merged\. Then start the deploy again on release\/M26\.test\. Nothing was merged: main and develop are as they were\.$/m
        )
        assert.strictEqual(outputs().conflict, 'main')
        assert.deepStrictEqual(written(requests), [`POST ${API.refs}`, `POST ${API.merges}`, `DELETE ${API.ref(TEMP.main)}`])
      })

      it('prints the MERGE_CONFLICT marker for develop and leaves the pull request open when the merge back conflicts', async (t) => {
        const { github, requests } = await octokitFor(withPull({ merges: [MERGE.main, MERGE.conflict] }))
        const { core, outputs, logged } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /main into develop stopped on a conflict/)

        // The trial merge brings main and the release branch into develop, and the conflict can
        // come from either. So the instruction merges both into develop, and main does not change.
        assert.match(
          logged(),
          /^MERGE_CONFLICT: merging main into develop conflicted\. Merge main into develop by hand, then release\/M26\.test into develop, resolve the conflict and push develop\. Then run this step again\. Nothing was merged: main and develop are as they were\.$/m
        )
        assert.strictEqual(outputs().conflict, 'develop')
        // The trial merges were made on the temporary branches only: the pull request is not merged.
        assert.deepStrictEqual(written(requests), TEMP_ONLY)
      })

      it('refuses a pull request that is not at the commit the branch was read at, before any write', async (t) => {
        const pushed = '9999999999999999999999999999999999999999'
        const { github, requests } = await octokitFor(
          repositoryWith({ pulls: [pull({ head: { ref: 'release/M26.test', sha: pushed, repo: { full_name: 'stellarwp/plugin' } } })] })
        )
        const { core, outputs } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          /Pull request #42 \(https:\/\/github\.com\/stellarwp\/plugin\/pull\/42\) is at 9999999, not at aaaaaaa, the commit that release\/M26\.test was read at.*Start the deploy again.*Nothing was merged: main and develop are as they were\./s
        )

        assert.deepStrictEqual(written(requests), [])
        assert.deepStrictEqual(outputs(), {})
      })

      it('says to approve the pull request on GitHub when GitHub refuses the merge for a missing approval', async (t) => {
        const { github, requests } = await octokitFor(withPull({ answer: PULL_MERGE.unapproved }))
        const { core, outputs, logged } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
          assert.strictEqual(
            error.message,
            'Pull request #42 is not approved on GitHub, and main requires an approval. Approve the pull request on GitHub ' +
              '(https://github.com/stellarwp/plugin/pull/42), then run this step again. GitHub answered (HTTP 405): ' +
              'Repository rule violations found. At least 1 approving review is required by reviewers with write access. ' +
              'Nothing was merged: main and develop are as they were.'
          )

          return true
        })

        // Not a conflict, and nothing moved. Every temporary branch is deleted.
        assert.doesNotMatch(logged(), /MERGE_CONFLICT/)
        assert.deepStrictEqual(movesAsked(requests), [])
        assert.deepStrictEqual(written(requests).slice(-3), [
          `PUT ${API.pullMerge(PULL_NUMBER)}`,
          `DELETE ${API.ref(TEMP.main)}`,
          `DELETE ${API.ref(TEMP.develop)}`,
        ])
        assert.deepStrictEqual(outputs(), {})
      })

      it('names the required check when GitHub refuses the merge for a check that has not reported or is failing', async (t) => {
        for (const [answer, state] of [
          [PULL_MERGE.check, 'expected'],
          [PULL_MERGE.failing, 'failing'],
        ]) {
          const { github } = await octokitFor(withPull({ answer }))
          const { core } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
            assert.strictEqual(
              error.message,
              'Pull request #42 cannot be merged yet, because the required check "ci / tests" has not passed. Run this step again ' +
                'once the check passes on the pull request (https://github.com/stellarwp/plugin/pull/42). GitHub answered (HTTP 405): ' +
                `Repository rule violations found. Required status check "ci / tests" is ${state}. ` +
                'Nothing was merged: main and develop are as they were.'
            )

            return true
          })
        }
      })

      it("points at the pull request when GitHub's refusal counts the required checks and names none", async (t) => {
        const { github } = await octokitFor(withPull({ answer: PULL_MERGE.checks }))
        const { core } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
          assert.strictEqual(
            error.message,
            'Pull request #42 cannot be merged yet, because required checks have not passed. The pull request shows which ones ' +
              '(https://github.com/stellarwp/plugin/pull/42). Run this step again once they pass. GitHub answered (HTTP 405): ' +
              'Repository rule violations found. 3 of 3 required status checks have not succeeded: 2 expected and 1 failing. ' +
              'Nothing was merged: main and develop are as they were.'
          )

          return true
        })
      })

      it("gives GitHub's answer and the pull request's link when GitHub refuses the merge for any other reason", async (t) => {
        for (const [answer, text] of [
          [PULL_MERGE.method, 'HTTP 405\\): Merge commits are not allowed on this repository\\.'],
          [PULL_MERGE.moved, 'HTTP 409\\): Head branch was modified\\. Review and try the merge again\\.'],
        ]) {
          const { github } = await octokitFor(withPull({ answer }))
          const { core } = await coreWithOutputs(t)

          await assert.rejects(
            runMerge({ github, core, env: mergeEnv() }),
            new RegExp(
              `^Error: GitHub refused to merge pull request #42 \\(${text} See the pull request ` +
                '\\(https://github\\.com/stellarwp/plugin/pull/42\\)\\. Nothing was merged: main and develop are as they were\\.$'
            )
          )
        }
      })

      it('refuses a draft pull request before any write, and says to mark it as ready', async (t) => {
        const { github, requests } = await octokitFor(repositoryWith({ pulls: [pull({ draft: true })] }))
        const { core } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
          assert.strictEqual(
            error.message,
            'Pull request #42 is a draft, and GitHub does not merge a draft. Mark the pull request as ready for review ' +
              '(https://github.com/stellarwp/plugin/pull/42), then run this step again. ' +
              'Nothing was merged: main and develop are as they were.'
          )

          return true
        })
        assert.deepStrictEqual(written(requests), [])
      })

      it("takes the pull request of this repository when a fork's pull request has the same branch name", async (t) => {
        // The head filter names the owner, and a fork inside the same organization has that owner too.
        const fork = pull({ number: 7, html_url: 'https://github.com/stellarwp/plugin/pull/7', head: { ...pull().head, repo: { full_name: 'stellarwp/plugin-fork' } } })
        const { github, requests } = await octokitFor(withPull({ pulls: [fork, pull()] }))
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv() })

        assert.ok(written(requests).includes(`PUT ${API.pullMerge(PULL_NUMBER)}`), written(requests).join('\n'))
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
      })

      it('finds the pull request on a later page of the list', async (t) => {
        const fork = pull({ number: 7, html_url: 'https://github.com/stellarwp/plugin/pull/7', head: { ...pull().head, repo: { full_name: 'stellarwp/plugin-fork' } } })
        const { github, requests } = await octokitFor(
          withPull().map((rule) =>
            rule.path === API.pulls()
              ? { ...rule, body: [fork], headers: { link: `<https://api.github.com${API.pulls()}&page=2>; rel="next"` } }
              : rule
          ).concat([{ method: 'GET', path: `${API.pulls()}&page=2`, body: [pull()] }])
        )
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv() })

        assert.ok(written(requests).includes(`PUT ${API.pullMerge(PULL_NUMBER)}`), written(requests).join('\n'))
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
      })

      it('merges without a pull request when the only one with that branch name comes from a fork', async (t) => {
        const fork = pull({ number: 7, head: { ...pull().head, repo: { full_name: 'stellarwp/plugin-fork' } } })
        const { github, requests } = await octokitFor(repositoryWith({ pulls: [fork] }))
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv() })

        assert.ok(!written(requests).some((line) => line.startsWith('PUT ')), written(requests).join('\n'))
        assert.strictEqual(outputs()['base-sha'], MERGED.main)
      })

      it('stops before any write when develop only takes pull requests, and says to leave develop-branch empty', async (t) => {
        // The merge of the pull request cannot be taken back. If develop refused its merge after
        // that, every run would leave the release on the base and fail.
        const { github, requests } = await octokitFor(withPull({ developRules: { body: [PULL_REQUEST_RULE] } }))
        const { core } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
          assert.strictEqual(
            error.message,
            "develop only takes changes through a pull request, so this step cannot merge main back into develop. Pass `develop-branch: ''` " +
              'to this action, and bring the release into develop with a pull request from main after the release. ' +
              'Nothing was merged: main and develop are as they were.'
          )

          return true
        })
        assert.deepStrictEqual(written(requests), [])
      })

      it('finds the rule of develop that requires a pull request on a later page of its rules', async (t) => {
        const developRules = {
          body: [{ type: 'deletion' }],
          headers: { link: `<https://api.github.com${API.rules('develop')}&page=2>; rel="next"` },
        }
        const { github, requests } = await octokitFor(
          withPull({ developRules, extra: [{ method: 'GET', path: `${API.rules('develop')}&page=2`, body: [PULL_REQUEST_RULE] }] })
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /^Error: develop only takes changes through a pull request/)
        assert.deepStrictEqual(written(requests), [])
      })

      it('stops before any write when a later page of the rules of develop cannot be read', async (t) => {
        const developRules = {
          body: [{ type: 'deletion' }],
          headers: { link: `<https://api.github.com${API.rules('develop')}&page=2>; rel="next"` },
        }
        const { github, requests } = await octokitFor(
          withPull({
            developRules,
            extra: [{ method: 'GET', path: `${API.rules('develop')}&page=2`, status: 500, body: { message: 'Server Error' } }],
          })
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /^Error: Reading the rules of develop failed \(HTTP 500\): Server Error\./)
        assert.deepStrictEqual(written(requests), [])
      })

      it('stops before any write when the rules of develop cannot be read', async (t) => {
        // Without the rules, the step cannot tell whether develop would refuse its merge after the
        // pull request is merged, which cannot be taken back.
        for (const developRules of [
          { status: 500, body: { message: 'Server Error' } },
          { status: 403, body: { message: 'Resource not accessible by integration' } },
        ]) {
          const { github, requests } = await octokitFor(withPull({ developRules }))
          const { core, outputs } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
            assert.strictEqual(
              error.message,
              `Reading the rules of develop failed (HTTP ${developRules.status}): ${developRules.body.message}. The merge of pull ` +
                'request #42 cannot be taken back, and the step merges main into develop after it. So the step does not merge the ' +
                'pull request while it cannot tell whether develop only takes changes through a pull request. ' +
                'Nothing was merged: main and develop are as they were. Run this step again.'
            )

            return true
          })
          assert.deepStrictEqual(written(requests), [], String(developRules.status))
          assert.deepStrictEqual(outputs(), {}, String(developRules.status))
        }
      })

      it('goes on when the pull request merge got no answer and the pull request turns out to be merged', async (t) => {
        const { github, requests } = await octokitFor(
          withPull({
            answer: PULL_MERGE.unanswered,
            extra: [{ method: 'GET', path: API.pull(PULL_NUMBER), body: pull({ state: 'closed', merged: true, merge_commit_sha: PULL_MERGED }) }],
          })
        )
        const { core, outputs, logged } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv() })

        assert.match(
          logged(),
          /::warning::The merge of pull request #42 failed \(HTTP 502: Server Error\), but GitHub merged the pull request\./
        )
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: DEVELOP_AFTER_PULL }]])
      })

      it('says nothing was merged when the pull request merge got no answer and the pull request is still open', async (t) => {
        const { github } = await octokitFor(
          withPull({ answer: PULL_MERGE.unanswered, extra: [{ method: 'GET', path: API.pull(PULL_NUMBER), body: pull() }] })
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          /^Error: GitHub did not merge pull request #42 \(HTTP 502: Server Error\)\. The pull request is still open \(https:\/\/github\.com\/stellarwp\/plugin\/pull\/42\)\. Nothing was merged: main and develop are as they were\. Run this step again\.$/
        )
      })

      it('says the pull request was closed, not that it is still open, when the merge got no answer and someone closed it', async (t) => {
        const { github } = await octokitFor(
          withPull({ answer: PULL_MERGE.unanswered, extra: [{ method: 'GET', path: API.pull(PULL_NUMBER), body: pull({ state: 'closed' }) }] })
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          /^Error: GitHub did not merge pull request #42 \(HTTP 502: Server Error\)\. The pull request was closed without being merged \(https:\/\/github\.com\/stellarwp\/plugin\/pull\/42\)\. Nothing was merged: main and develop are as they were\. Reopen the pull request, then run this step again\.$/
        )
      })

      it('does not say nothing was merged when the pull request merge got no answer and the pull request cannot be read', async (t) => {
        const { github } = await octokitFor(
          withPull({ answer: PULL_MERGE.unanswered, extra: [{ method: 'GET', path: API.pull(PULL_NUMBER), status: 500, body: { message: 'Server Error' } }] })
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
          assert.strictEqual(
            error.message,
            'The merge of pull request #42 failed (HTTP 502: Server Error), and this step could not confirm whether GitHub merged ' +
              'the pull request. Check the pull request (https://github.com/stellarwp/plugin/pull/42) before running this step again.'
          )

          return true
        })
      })

      describe('when the merge commit of the pull request is not the release that was checked', () => {
        /** Develop is not written: no third temporary branch, no merge into it and no update. */
        const DEVELOP_UNTOUCHED = [
          `POST ${API.refs}`,
          `POST ${API.merges}`,
          `POST ${API.refs}`,
          `POST ${API.merges}`,
          `PUT ${API.pullMerge(PULL_NUMBER)}`,
          `DELETE ${API.ref(TEMP.main)}`,
          `DELETE ${API.ref(TEMP.develop)}`,
        ]

        it('stops before develop when GitHub merged the pull request into another base', async (t) => {
          // Someone changed the base of the pull request after this step read it. The merge
          // endpoint merges into the base that the pull request has when the request arrives.
          const { github, requests } = await octokitFor(
            withPull({ extra: [{ method: 'GET', path: API.pull(PULL_NUMBER), body: pull({ state: 'closed', merged: true, base: { ref: 'staging' } }) }] })
          )
          const { core, outputs } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
            assert.strictEqual(
              error.message,
              'GitHub merged pull request #42 into staging, not into main. The base of the pull request was changed while this ' +
                'step was running. staging has the release as 2222222, and main and develop are as they were. Check staging and ' +
                'the pull request (https://github.com/stellarwp/plugin/pull/42) before you release.'
            )

            return true
          })
          assert.deepStrictEqual(written(requests), DEVELOP_UNTOUCHED)
          assert.deepStrictEqual(outputs(), {})
        })

        it('stops before develop when the merge on a request that got no answer merged another commit of the release branch', async (t) => {
          // The request got no answer and was not applied. Meanwhile someone pushed to the release
          // branch and merged the pull request at that commit.
          const OTHER_MERGE = '6666666666666666666666666666666666666666'
          const pushed = '9999999999999999999999999999999999999999'
          const { github, requests } = await octokitFor(
            withPull({
              answer: PULL_MERGE.unanswered,
              extra: [
                { method: 'GET', path: API.pull(PULL_NUMBER), body: pull({ state: 'closed', merged: true, merge_commit_sha: OTHER_MERGE }) },
                commit(OTHER_MERGE, [TIP.main, pushed]),
              ],
            })
          )
          const { core } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
            assert.strictEqual(
              error.message,
              'GitHub merged pull request #42 as 6666666, which merged 9999999, not aaaaaaa, the commit that this step checked. ' +
                'release/M26.test received a commit while this step was running, and the pull request was merged at that commit. ' +
                'main has that merge, and develop was not changed. Check the pull request (https://github.com/stellarwp/plugin/pull/42), ' +
                'and finish the release by hand or release another version.'
            )

            return true
          })
          assert.deepStrictEqual(written(requests), DEVELOP_UNTOUCHED)
        })

        it('stops before develop when the pull request was merged on a base that does not contain the tip the merges were tried on', async (t) => {
          const RESET = '7777777777777777777777777777777777777777'
          const { github, requests } = await octokitFor(
            withPull({
              extra: [
                commit(PULL_MERGED, [RESET, TIP['release/M26.test']]),
                { method: 'GET', path: API.compare(RESET, TIP.main), body: { status: 'diverged' } },
              ],
            })
          )
          const { core } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
            assert.strictEqual(
              error.message,
              'GitHub merged pull request #42 as 2222222 on 7777777, which does not contain bbbbbbb, the commit of main that the ' +
                'merges were tried on. main was reset while this step was running. main has that merge, and develop was not ' +
                'changed. Check main and the pull request (https://github.com/stellarwp/plugin/pull/42), and finish the release ' +
                'by hand or release another version.'
            )

            return true
          })
          assert.deepStrictEqual(written(requests), DEVELOP_UNTOUCHED)
        })

        it('stops before develop when the base no longer contains the merge commit', async (t) => {
          // Someone reset main right after GitHub merged the pull request.
          const RESET = '4444444444444444444444444444444444444444'
          const { github, requests } = await octokitFor(
            readAgain(withPull({ extra: [{ method: 'GET', path: API.compare(RESET, PULL_MERGED), body: { status: 'diverged' } }] }), {
              main: RESET,
            })
          )
          const { core } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
            assert.strictEqual(
              error.message,
              'GitHub merged pull request #42 as 2222222, but main is now at 4444444 and does not contain it. main was reset after ' +
                'the merge. develop was not changed. Check main and the pull request (https://github.com/stellarwp/plugin/pull/42), ' +
                'and finish the release by hand or release another version.'
            )

            return true
          })
          assert.deepStrictEqual(written(requests), DEVELOP_UNTOUCHED)
        })

        it('goes on when the base received another commit after the merge of the pull request', async (t) => {
          const NEXT = '4444444444444444444444444444444444444444'
          const { github, requests } = await octokitFor(
            readAgain(withPull({ extra: [{ method: 'GET', path: API.compare(NEXT, PULL_MERGED), body: { status: 'ahead' } }] }), { main: NEXT })
          )
          const { core, outputs } = await coreWithOutputs(t)

          await runMerge({ github, core, env: mergeEnv() })

          // Develop receives the pull request's merge commit, not main's later tip.
          assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: DEVELOP_AFTER_PULL }]])
          assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        })

        it('goes on when the base received a commit between the trial merge and the merge of the pull request', async (t) => {
          // GitHub merges the pull request on the base's tip at that moment, which descends from
          // the tip that the merges were tried on.
          const LATER = '7777777777777777777777777777777777777777'
          const { github, requests } = await octokitFor(
            withPull({
              merges: [MERGE.main, MERGE.develop, { status: 201, body: mergeCommit(DEVELOP_AFTER_PULL, [TIP.develop, PULL_MERGED]) }],
              extra: [
                commit(PULL_MERGED, [LATER, TIP['release/M26.test']]),
                { method: 'GET', path: API.compare(LATER, TIP.main), body: { status: 'ahead' } },
              ],
            })
          )
          const { core, outputs } = await coreWithOutputs(t)

          await runMerge({ github, core, env: mergeEnv() })

          assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: DEVELOP_AFTER_PULL }]])
          assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        })

        it('does not go on when the pull request or its merge commit cannot be read again', async (t) => {
          for (const [what, path] of [
            ['the pull request', API.pull(PULL_NUMBER)],
            ['that merge', API.commit(PULL_MERGED)],
          ]) {
            const { github, requests } = await octokitFor(withPull({ extra: [{ method: 'GET', path, status: 500, body: { message: 'Server Error' } }] }))
            const { core } = await coreWithOutputs(t)

            await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
              assert.strictEqual(
                error.message,
                `GitHub merged pull request #42 as 2222222, but reading ${what} again failed (HTTP 500): Server Error, so this ` +
                  'step cannot confirm that it is the release it checked. develop was not changed. Check the pull request ' +
                  '(https://github.com/stellarwp/plugin/pull/42) before running this step again.'
              )

              return true
            })
            assert.deepStrictEqual(written(requests), DEVELOP_UNTOUCHED, what)
          }
        })
      })

      it('refuses a trial merge that takes another version from the base, before merging the pull request', async (t) => {
        const { github, requests } = await octokitFor(withPull({ extra: files({ 'plugin.php': 'Version: 4.18.0\n' }, MERGED.main) }))
        const { core } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /^Error: The merge of release\/M26\.test into main holds 4\.18\.0 in plugin\.php, not 4\.17\.0\. .* Nothing was merged: main and develop are as they were\.$/)
        assert.ok(!written(requests).includes(`PUT ${API.pullMerge(PULL_NUMBER)}`), written(requests).join('\n'))
        assert.deepStrictEqual(movesAsked(requests), [])
      })

      it('stops before develop when the merge of the pull request holds another version', async (t) => {
        // The base received a commit that changed the version between the trial merge and the
        // merge of the pull request. GitHub merged on top of it.
        const { github, requests } = await octokitFor(withPull({ extra: files({ 'plugin.php': 'Version: 4.18.0\n' }, PULL_MERGED) }))
        const { core, outputs } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
          assert.strictEqual(
            error.message,
            'The merge of pull request #42 (2222222) holds 4.18.0 in plugin.php, not 4.17.0. main received a commit that changed ' +
              'the version after the merges were tried. main has the release, because pull request #42 was merged, and develop ' +
              'was not changed. The release cannot go on from that commit. Finish it by hand, or release another version.'
          )

          return true
        })
        assert.deepStrictEqual(movesAsked(requests), [])
        // The two trial branches only: no temporary branch for develop after the merge.
        assert.strictEqual(written(requests).filter((line) => line === `POST ${API.refs}`).length, 2)
        assert.deepStrictEqual(outputs(), {})
      })

      describe('after the pull request was merged', () => {
        /** What every failure message says from then on, in place of "Nothing was merged". */
        const BASE_HAS_IT = 'main has the release, because pull request #42 was merged, and develop does not have it yet.'
        const RESTORE = 'If GitHub deleted release/M26.test when the pull request was merged, restore the branch on the pull request before the next run.'

        /** Each way the merge into develop can fail once the base holds the release. */
        const FAILURES = {
          'the merge into develop conflicts': { merges: [MERGE.main, MERGE.develop, MERGE.conflict] },
          'the temporary branch already holds the merge commit': { merges: [MERGE.main, MERGE.develop, MERGE.done] },
          'the merge is made on another commit': {
            merges: [MERGE.main, MERGE.develop, { status: 201, body: mergeCommit(DEVELOP_AFTER_PULL, [TAG_COMMIT, PULL_MERGED]) }],
          },
          'the third temporary branch cannot be created': {
            tempBranch: { responses: [{ status: 201, body: {} }, { status: 201, body: {} }, { status: 422, body: { message: 'Reference update failed' } }] },
          },
          'the repository cannot be read': { repository: { status: 500, body: { message: 'boom' } } },
          'the update got no answer and develop is where it was': { move: MOVE.unanswered },
          'the update is refused by a rule': { move: MOVE.restricted },
          'develop received a commit': {
            move: MOVE.moved,
            developLater: TAG_COMMIT,
            extra: [{ method: 'GET', path: API.compare(TAG_COMMIT, DEVELOP_AFTER_PULL), body: { status: 'diverged' } }],
          },
          'develop cannot be read after a failed update': { move: MOVE.unanswered, developLater: { status: 500, body: { message: 'boom' } } },
        }

        function rulesFor({ repository, developLater, ...options }, base = withPull) {
          let rules = base(options)
          if (repository !== undefined) {
            rules = rules.map((rule) => (rule.path === API.repository ? { ...rule, ...repository } : rule))
          }

          return developLater === undefined ? rules : readAgain(rules, { develop: developLater })
        }

        for (const [name, failure] of Object.entries(FAILURES)) {
          it(`says that the base has the release, and to restore the release branch, when ${name}`, async (t) => {
            const { github, requests } = await octokitFor(rulesFor(failure))
            const { core } = await coreWithOutputs(t)

            await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
              // When develop cannot be read, the message does not say what develop holds.
              assert.ok(error.message.includes('main has the release, because pull request #42 was merged'), error.message)
              assert.ok(error.message.includes(RESTORE), error.message)
              assert.doesNotMatch(error.message, /Nothing was merged/)

              return true
            })
            // Every temporary branch that was created is deleted: the two of the trial merges, and
            // the third one unless GitHub refused to create it.
            const third = name === 'the third temporary branch cannot be created' ? [] : [`DELETE ${API.ref(TEMP_AFTER_PULL)}`]
            assert.deepStrictEqual(
              written(requests).filter((line) => line.startsWith('DELETE ')),
              [`DELETE ${API.ref(TEMP.main)}`, `DELETE ${API.ref(TEMP.develop)}`, ...third]
            )
          })
        }

        it('prints the MERGE_CONFLICT marker for develop, with the merge to make by hand', async (t) => {
          const { github } = await octokitFor(rulesFor(FAILURES['the merge into develop conflicts']))
          const { core, outputs, logged } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
            assert.strictEqual(
              error.message,
              'Merging main into develop stopped on a conflict. Merge main into develop by hand, resolve the conflict and push develop. ' +
                `Then run this step again. It finds the merges done and goes on with the release. ${BASE_HAS_IT} ${RESTORE}`
            )

            return true
          })
          assert.match(logged(), /^MERGE_CONFLICT: merging main into develop conflicted\./m)
          assert.strictEqual(outputs().conflict, 'develop')
        })

        it('says to leave develop-branch empty when develop turns out to only take pull requests', async (t) => {
          const refused = {
            body: {
              data: { updateRefs: null },
              errors: [{ type: 'UNPROCESSABLE', path: ['updateRefs'], message: "Branch 'refs/heads/develop' is protected: Changes must be made through a pull request.." }],
            },
          }
          const { github } = await octokitFor(rulesFor({ move: refused }))
          const { core } = await coreWithOutputs(t)

          await assert.rejects(
            runMerge({ github, core, env: mergeEnv() }),
            /^Error: GitHub did not move develop: Branch 'refs\/heads\/develop' is protected: Changes must be made through a pull request\. main has the release, because pull request #42 was merged, and develop does not have it yet\. .*develop only takes changes through a pull request\. Pass `develop-branch: ''` to this action, and bring the release into develop with a pull request from main\.$/
          )
        })

        it('does not mention the release branch when the run named the pull request with pr', async (t) => {
          const withInput = (options) =>
            withPull({ ...options, pulls: [], extra: [{ method: 'GET', path: API.pull(PULL_NUMBER), body: pull() }, ...(options.extra ?? [])] })
          const { github } = await octokitFor(rulesFor(FAILURES['the merge into develop conflicts'], withInput))
          const { core } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) }), (error) => {
            assert.ok(error.message.endsWith(BASE_HAS_IT), error.message)
            assert.doesNotMatch(error.message, /restore/)

            return true
          })
        })
      })

      it('moves only develop on a retry after the pull request was merged, without looking for a pull request', async (t) => {
        // The first run merged the pull request and failed before develop moved. Main's tip is the
        // pull request's merge commit, whose second parent is the release branch's tip.
        const { github, requests } = await octokitFor(
          repositoryWith({
            merges: [MERGE_AFTER_PULL],
            extra: [
              holds(PULL_MERGED),
              commit(PULL_MERGED, [TIP.main, TIP['release/M26.test']]),
              { method: 'GET', path: API.compare(TIP.develop, PULL_MERGED), body: { status: 'diverged' } },
            ],
          }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: PULL_MERGED } } } : rule))
        )
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv() })

        assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: DEVELOP_AFTER_PULL }]])
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        assert.ok(!requested(requests).includes(`GET ${API.pulls()}`), requested(requests).join('\n'))
        assert.ok(!requested(requests).includes(`GET ${API.rules()}`), requested(requests).join('\n'))
      })

      describe('on a retry after another commit reached the base', () => {
        // The first run merged the pull request and failed before develop moved. Then another pull
        // request reached main, so main's tip is a commit on top of the pull request's merge commit.
        const LATER = '9999999999999999999999999999999999999999'
        const OTHER = '8888888888888888888888888888888888888888'
        const MERGED_PULL = pull({ state: 'closed', merged_at: '2026-12-17T12:00:00Z', merge_commit_sha: PULL_MERGED })

        /** The rules of that retry. `closedPulls` answers the list of the closed pull requests. */
        function movedOn({ closedPulls = { body: [MERGED_PULL] }, mergeCommitParents = [TIP.main, TIP['release/M26.test']] } = {}) {
          return repositoryWith({
            merges: [MERGE_AFTER_PULL],
            closedPulls,
            extra: [
              holds(LATER),
              commit(LATER, [PULL_MERGED, OTHER]),
              commit(PULL_MERGED, mergeCommitParents),
              holds(LATER, PULL_MERGED),
              { method: 'GET', path: API.compare(TIP.develop, PULL_MERGED), body: { status: 'diverged' } },
            ],
          }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: LATER } } } : rule))
        }

        it('merges the merge commit of the merged pull request into develop, found among the closed pull requests', async (t) => {
          // A closed pull request that was not merged, one from a fork and one at another commit
          // come first in the list. None of them merged the release branch.
          const closedPulls = {
            body: [
              pull({ number: 41, state: 'closed', merged_at: null, merge_commit_sha: OTHER }),
              pull({ number: 40, state: 'closed', merged_at: '2026-12-16T12:00:00Z', merge_commit_sha: OTHER, head: { ...pull().head, repo: { full_name: 'someone/plugin' } } }),
              pull({ number: 39, state: 'closed', merged_at: '2026-12-15T12:00:00Z', merge_commit_sha: OTHER, head: { ...pull().head, sha: TIP.main } }),
              MERGED_PULL,
            ],
          }
          const { github, requests } = await octokitFor(movedOn({ closedPulls }))
          const { core, outputs, logged } = await coreWithOutputs(t)

          await runMerge({ github, core, env: mergeEnv() })

          assert.deepStrictEqual(mergesAsked(requests), [
            { base: TEMP.develop, head: PULL_MERGED, commit_message: 'Merge main back into develop (release/M26.test)' },
          ])
          assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: DEVELOP_AFTER_PULL }]])
          assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
          assert.match(logged(), /main has moved on since pull request #42 was merged\. 4\.17\.0 builds at 2222222222222222222222222222222222222222, the commit that merged release\/M26\.test into main\./)
          // The open pull requests are not looked for: main already has the release.
          assert.ok(!requested(requests).includes(`GET ${API.pulls()}`), requested(requests).join('\n'))
        })

        it('finds the merged pull request on a later page of the closed pull requests', async (t) => {
          const closedPulls = {
            body: [pull({ number: 41, state: 'closed', merged_at: null, merge_commit_sha: OTHER })],
            headers: { link: `<https://api.github.com${API.closedPulls()}&page=2>; rel="next"` },
          }
          const { github, requests } = await octokitFor(
            movedOn({ closedPulls }).concat([{ method: 'GET', path: `${API.closedPulls()}&page=2`, body: [MERGED_PULL] }])
          )
          const { core, outputs } = await coreWithOutputs(t)

          await runMerge({ github, core, env: mergeEnv() })

          assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: DEVELOP_AFTER_PULL }]])
          assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        })

        it('goes past a merged pull request whose merge commit does not check out, to the one that does', async (t) => {
          // An earlier pull request of a reused release branch was merged at the same commit, and
          // its merge commit did not merge the release branch: its second parent is another commit.
          const EARLIER = '7777777777777777777777777777777777777777'
          const closedPulls = {
            body: [pull({ number: 40, state: 'closed', merged_at: '2026-12-16T12:00:00Z', merge_commit_sha: EARLIER }), MERGED_PULL],
          }
          const { github, requests } = await octokitFor(movedOn({ closedPulls }).concat([commit(EARLIER, [TIP.main, OTHER])]))
          const { core, outputs } = await coreWithOutputs(t)

          await runMerge({ github, core, env: mergeEnv() })

          assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: DEVELOP_AFTER_PULL }]])
          assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        })

        it('refuses the retry as before when the merge commit of the pull request does not check out', async (t) => {
          for (const [name, rules] of [
            ['its second parent is not the release branch', movedOn({ mergeCommitParents: [TIP.main, OTHER] })],
            [
              'main does not contain it',
              movedOn().map((rule) => (rule.path === API.compare(LATER, PULL_MERGED) ? { ...rule, body: { status: 'diverged' } } : rule)),
            ],
            ['no closed pull request was merged', movedOn({ closedPulls: { body: [pull({ state: 'closed', merged_at: null, merge_commit_sha: PULL_MERGED })] } })],
            ['the token may not list the pull requests', movedOn({ closedPulls: { status: 403, body: { message: 'Resource not accessible by integration' } } })],
          ]) {
            const { github, requests } = await octokitFor(rules)
            const { core, outputs } = await coreWithOutputs(t)

            await assert.rejects(
              runMerge({ github, core, env: mergeEnv() }),
              /^Error: main already had release\/M26\.test and has moved on since: its tip 9999999999999999999999999999999999999999 is not the commit that merged release\/M26\.test, so a build from it would publish other changes under 4\.17\.0\./,
              name
            )
            assert.deepStrictEqual(written(requests), [], name)
            assert.deepStrictEqual(outputs(), {}, name)
          }
        })

        it('fails, naming the list, when the closed pull requests cannot be listed for another reason', async (t) => {
          const { github, requests } = await octokitFor(
            movedOn({ closedPulls: { status: 500, body: { message: 'Server Error', documentation_url: 'https://docs.github.com/rest/pulls/pulls#list-pull-requests' } } })
          )
          const { core } = await coreWithOutputs(t)

          await assert.rejects(
            runMerge({ github, core, env: mergeEnv() }),
            /^Error: Looking for the merged pull request of release\/M26\.test into main failed \(HTTP 500\): Server Error\. Nothing was merged: main and develop are as they were\.$/
          )
          assert.deepStrictEqual(written(requests), [])
        })
      })

      it('writes nothing when someone already merged the pull request by hand', async (t) => {
        const { github, requests } = await octokitFor(
          repositoryWith({
            extra: [holds(PULL_MERGED), commit(PULL_MERGED, [TIP.main, TIP['release/M26.test']]), holds(TIP.develop, PULL_MERGED)],
          }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: PULL_MERGED } } } : rule))
        )
        const { core, outputs, logged } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv() })

        assert.match(logged(), /main already has release\/M26\.test: nothing to merge/)
        assert.deepStrictEqual(written(requests), [])
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        assert.ok(!requested(requests).includes(`GET ${API.pulls()}`), requested(requests).join('\n'))
      })
    })

    describe('without a pull request', () => {
      it('stops before any write when a rule of the base requires a pull request, and says to open one', async (t) => {
        const { github, requests } = await octokitFor(repositoryWith({ rules: { body: [{ type: 'deletion' }, PULL_REQUEST_RULE] } }))
        const { core, outputs } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), (error) => {
          assert.strictEqual(
            error.message,
            'main only takes changes through a pull request, and release/M26.test has no open pull request into main. ' +
              'Open that pull request and have it approved, then run this step again. On that run, this step merges the pull request. ' +
              'Nothing was merged: main and develop are as they were.'
          )

          return true
        })

        // No temporary branch was created.
        assert.deepStrictEqual(written(requests), [])
        assert.deepStrictEqual(outputs(), {})
      })

      it('finds the rule of the base that requires a pull request on a later page of its rules', async (t) => {
        const rules = { body: [{ type: 'deletion' }], headers: { link: `<https://api.github.com${API.rules()}&page=2>; rel="next"` } }
        const { github, requests } = await octokitFor(
          repositoryWith({ rules, extra: [{ method: 'GET', path: `${API.rules()}&page=2`, body: [PULL_REQUEST_RULE] }] })
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv() }), /^Error: main only takes changes through a pull request/)
        assert.deepStrictEqual(written(requests), [])
      })

      it('merges as before when the rules of the base cannot be read', async (t) => {
        for (const rules of [
          { status: 403, body: { message: 'Resource not accessible by integration' } },
          { status: 404, body: { message: 'Not Found' } },
          { status: 500, body: { message: 'boom' } },
        ]) {
          const { github, requests } = await octokitFor(repositoryWith({ rules }))
          const { core, outputs } = await coreWithOutputs(t)

          await runMerge({ github, core, env: mergeEnv() })

          assert.strictEqual(movesAsked(requests).length, 1, String(rules.status))
          assert.strictEqual(outputs()['base-sha'], MERGED.main, String(rules.status))
        }
      })

      it('merges as before, with a warning, when the token may not list the pull requests', async (t) => {
        for (const refused of [
          { status: 403, body: { message: 'Resource not accessible by integration' } },
          { status: 404, body: { message: 'Not Found' } },
        ]) {
          const { github, requests } = await octokitFor(
            repositoryWith().map((rule) => (rule.path === API.pulls() ? { method: 'GET', path: API.pulls(), ...refused } : rule))
          )
          const { core, outputs, logged } = await coreWithOutputs(t)

          await runMerge({ github, core, env: mergeEnv() })

          assert.ok(
            logged().includes(
              `::warning::The pull requests of stellarwp/plugin could not be listed (HTTP ${refused.status}): ${refused.body.message}. ` +
                'The step goes on as if release/M26.test had no pull request into main. To merge a release through its pull request, ' +
                'give the job `pull-requests: read`.'
            ),
            logged()
          )
          assert.strictEqual(movesAsked(requests).length, 1)
          assert.strictEqual(outputs()['base-sha'], MERGED.main)
        }
      })

      it('names the missing permission when a protection the rules do not list refuses the update and the pull requests could not be listed', async (t) => {
        const refused = { status: 403, body: { message: 'Resource not accessible by integration' } }
        const { github } = await octokitFor(
          repositoryWith({ move: MOVE.protected }).map((rule) =>
            rule.path === API.pulls() ? { method: 'GET', path: API.pulls(), ...refused } : rule
          )
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          /Changes must be made through a pull request\. Nothing was merged: main and develop are as they were\. This step could not list the pull requests of stellarwp\/plugin \(HTTP 403\), so it does not know whether release\/M26\.test has one\. Give the job `pull-requests: read`, make sure release\/M26\.test has an approved pull request into main, then run this step again\.$/
        )
      })

      it('names the missing permission when the base requires a pull request and the pull requests could not be listed', async (t) => {
        const refused = { status: 403, body: { message: 'Resource not accessible by integration' } }
        const { github, requests } = await octokitFor(
          repositoryWith({ rules: { body: [PULL_REQUEST_RULE] } }).map((rule) =>
            rule.path === API.pulls() ? { method: 'GET', path: API.pulls(), ...refused } : rule
          )
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          /^Error: main only takes changes through a pull request, and this step could not list the pull requests of stellarwp\/plugin \(HTTP 403\)\. Give the job `pull-requests: read`, then run this step again\. On that run, this step merges the pull request of release\/M26\.test\. Nothing was merged: main and develop are as they were\.$/
        )
        assert.deepStrictEqual(written(requests), [])
      })

      it('fails when the pull requests cannot be listed for another reason', async (t) => {
        const { github, requests } = await octokitFor(
          repositoryWith().map((rule) =>
            rule.path === API.pulls()
              ? {
                  method: 'GET',
                  path: API.pulls(),
                  status: 500,
                  body: { message: 'Server Error.', documentation_url: 'https://docs.github.com/rest/pulls/pulls#list-pull-requests' },
                }
              : rule
          )
        )
        const { core } = await coreWithOutputs(t)

        // GitHub's answer comes without the address of the documentation, and with one period.
        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          /^Error: Looking for the pull request of release\/M26\.test into main failed \(HTTP 500\): Server Error\. Nothing was merged: main and develop are as they were\.$/
        )
        assert.deepStrictEqual(written(requests), [])
      })

      it('says to open a pull request when the update is refused by a protection the rules do not list', async (t) => {
        // The older branch protection is not in the rules endpoint, so the merges are made and
        // GitHub refuses the update that would move the base.
        const { github } = await octokitFor(repositoryWith({ move: MOVE.protected }))
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv() }),
          /^Error: GitHub did not move main and develop together: Branch 'refs\/heads\/main' is protected: Changes must be made through a pull request\. Nothing was merged: main and develop are as they were\. Open a pull request from release\/M26\.test into main and have it approved, then run this step again\. On that run, this step merges the pull request\.$/
        )
      })
    })

    describe('with the pr input', () => {
      /** The rules of a repository where the pull request is read by its number. */
      function withPullInput({ given = pull(), answer = PULL_MERGE.done, ...options } = {}) {
        const rules = repositoryWith({
          ...options,
          extra: [
            { method: 'GET', path: API.pull(PULL_NUMBER), body: given },
            pullMerge(answer),
            ...(options.extra ?? []),
            commit(PULL_MERGED, [TIP.main, TIP['release/M26.test']]),
          ],
        })

        // An open pull request gets merged, and main is then read again at its merge commit.
        return given.merged ? rules : readAgain(rules, { main: PULL_MERGED })
      }

      it('reads that pull request and merges it, without listing pull requests or reading the release branch by name', async (t) => {
        // The repository answers 404 for the release branch: a read of it by name would fail the run.
        const { github, requests } = await octokitFor(withPullInput({ branches: ['main'], merges: [MERGE.main] }))
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42', INPUT_DEVELOP_BRANCH: '' }) })

        assert.deepStrictEqual(requested(requests), [
          `GET ${API.tag}`,
          `GET ${API.pull(PULL_NUMBER)}`,
          `GET ${API.branch('main')}`,
          // The version is read at the pull request's commit.
          `GET ${API.file('.puprc')}`,
          `GET ${API.file('plugin.php')}`,
          `GET ${API.file('readme.txt')}`,
          `GET ${API.compare(TIP.main)}`,
          `POST ${API.refs}`,
          `POST ${API.merges}`,
          // The trial merge holds the version.
          `GET ${API.file('.puprc', MERGED.main)}`,
          `GET ${API.file('plugin.php', MERGED.main)}`,
          `GET ${API.file('readme.txt', MERGED.main)}`,
          `PUT ${API.pullMerge(PULL_NUMBER)}`,
          // The merge is checked: the pull request's base, its merge commit, that main holds it, and
          // its version.
          `GET ${API.pull(PULL_NUMBER)}`,
          `GET ${API.commit(PULL_MERGED)}`,
          `GET ${API.branch('main')}`,
          `GET ${API.file('.puprc', PULL_MERGED)}`,
          `GET ${API.file('plugin.php', PULL_MERGED)}`,
          `GET ${API.file('readme.txt', PULL_MERGED)}`,
          `DELETE ${API.ref(TEMP.main)}`,
        ])
        assert.deepStrictEqual(
          requests.find((request) => request.method === 'PUT').body,
          { merge_method: 'merge', sha: TIP['release/M26.test'] }
        )
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        assert.strictEqual(outputs().branch, 'release/M26.test')
      })

      it('refuses a pull request of another branch, with another base or from a fork, before reading anything else', async (t) => {
        const head = pull().head
        for (const [given, message] of [
          [pull({ head: { ...head, ref: 'release/other' } }), /Pull request #42 is the pull request of release\/other, not of release\/M26\.test, the branch this step was given\. Nothing was merged\./],
          [pull({ base: { ref: 'develop-2' } }), /Pull request #42 targets develop-2, not main, the base branch of this step\. Nothing was merged\./],
          [pull({ head: { ...head, repo: { full_name: 'someone/plugin' } } }), /Pull request #42 comes from someone\/plugin, not from a branch of stellarwp\/plugin\. Nothing was merged\./],
          [pull({ head: { ...head, repo: null } }), /Pull request #42 comes from a repository that no longer exists, not from a branch of stellarwp\/plugin\. Nothing was merged\./],
        ]) {
          const { github, requests } = await octokitFor(withPullInput({ given }))
          const { core } = await coreWithOutputs(t)

          await assert.rejects(runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) }), message)
          assert.deepStrictEqual(requested(requests), [`GET ${API.tag}`, `GET ${API.pull(PULL_NUMBER)}`])
        }
      })

      it('refuses a pull request that is not at head, the commit the run was started on', async (t) => {
        const head = '9999999999999999999999999999999999999999'
        const { github, requests } = await octokitFor(withPullInput())
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42', INPUT_HEAD: head }) }),
          /^Error: Pull request #42 is at aaaaaaa, not at 9999999, the commit that head names\. In a run started on the base branch, github\.sha is a commit of the base\. Leave head empty there, or pass the commit of the pull request that was reviewed\. Nothing was merged\.$/
        )
        assert.deepStrictEqual(written(requests), [])
      })

      it('writes nothing for a pull request that is already merged, with the release branch deleted', async (t) => {
        const merged = pull({ state: 'closed', merged: true, merge_commit_sha: PULL_MERGED })
        const { github, requests } = await octokitFor(
          withPullInput({
            given: merged,
            branches: ['main', 'develop'],
            extra: [holds(PULL_MERGED), commit(PULL_MERGED, [TIP.main, TIP['release/M26.test']]), holds(TIP.develop, PULL_MERGED)],
          }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: PULL_MERGED } } } : rule))
        )
        const { core, outputs, logged } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) })

        assert.match(logged(), /main already has release\/M26\.test: nothing to merge/)
        assert.deepStrictEqual(written(requests), [])
        // The retry rules of a run without the input: the base's tip is the commit that merged the branch.
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        assert.ok(!requested(requests).includes(`GET ${API.branch('release/M26.test')}`), requested(requests).join('\n'))
      })

      it('merges the merge commit of that pull request into develop when another commit reached the base since', async (t) => {
        // The first run merged the pull request and failed before develop moved. Then another pull
        // request reached main, and the repository deleted the release branch.
        const later = '9999999999999999999999999999999999999999'
        const after = { status: 201, body: mergeCommit(TAG_COMMIT, [TIP.develop, PULL_MERGED]) }
        const merged = pull({ state: 'closed', merged: true, merge_commit_sha: PULL_MERGED })
        const withRetry = (mergeCommitParents) =>
          withPullInput({
            given: merged,
            branches: ['main', 'develop'],
            merges: [after],
            extra: [
              holds(later),
              commit(later, [PULL_MERGED, '8888888888888888888888888888888888888888']),
              commit(PULL_MERGED, mergeCommitParents),
              holds(later, PULL_MERGED),
              { method: 'GET', path: API.compare(TIP.develop, PULL_MERGED), body: { status: 'diverged' } },
            ],
          }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: later } } } : rule))

        const { github, requests } = await octokitFor(withRetry([TIP.main, TIP['release/M26.test']]))
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) })

        assert.deepStrictEqual(mergesAsked(requests).map(({ head }) => head), [PULL_MERGED])
        assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: TAG_COMMIT }]])
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        // The pull request names its merge commit, so no pull request is listed.
        assert.ok(!requested(requests).some((line) => line.startsWith(`GET ${REPO}/pulls?`)), requested(requests).join('\n'))

        // A merge commit whose second parent is not the release branch is not the release's merge.
        const refused = await octokitFor(withRetry([TIP.main, '8888888888888888888888888888888888888888']))
        await assert.rejects(
          runMerge({ github: refused.github, core, env: mergeEnv({ INPUT_PR: '42' }) }),
          /^Error: main already had release\/M26\.test and has moved on since:/
        )
        assert.deepStrictEqual(written(refused.requests), [])
      })

      it("refuses a merged pull request whose merge commit the base no longer contains, even when the base's tip merged the same commit", async (t) => {
        // The pull request merged the release as PULL_MERGED. Then main was reset and the same
        // release commit was merged again on another commit. That tip merges the release branch
        // too, but it is not what the pull request merged, and it can carry other changes.
        const again = '5555555555555555555555555555555555555555'
        const merged = pull({ state: 'closed', merged: true, merge_commit_sha: PULL_MERGED })
        const { github, requests } = await octokitFor(
          withPullInput({
            given: merged,
            branches: ['main', 'develop'],
            extra: [
              holds(again),
              commit(again, ['8888888888888888888888888888888888888888', TIP['release/M26.test']]),
              commit(PULL_MERGED, [TIP.main, TIP['release/M26.test']]),
              { method: 'GET', path: API.compare(again, PULL_MERGED), body: { status: 'diverged' } },
              holds(TIP.develop, again),
            ],
          }).map((rule) => (rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: again } } } : rule))
        )
        const { core, outputs } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) }), (error) => {
          assert.strictEqual(
            error.message,
            'Pull request #42 merged release/M26.test as 2222222, and main is at 5555555 and does not contain that commit. main was ' +
              "reset or rewritten since. This step only goes on from the pull request's merge commit, so finish the release by " +
              'hand or release another version. Nothing was merged: main and develop are as they were.'
          )

          return true
        })
        assert.deepStrictEqual(written(requests), [])
        assert.deepStrictEqual(outputs(), {})
      })

      it('goes on from a fast-forward by hand, where the pull request records the release commit itself', async (t) => {
        // A conflict resolved by hand can leave main fast-forwarded to the release branch. GitHub
        // then marks the pull request as merged, and its merge commit is no merge of the branch.
        const merged = pull({ state: 'closed', merged: true, merge_commit_sha: TIP['release/M26.test'] })
        const { github, requests } = await octokitFor(
          withPullInput({
            given: merged,
            branches: ['main', 'develop'],
            extra: [
              holds(TIP['release/M26.test']),
              commit(TIP['release/M26.test'], [TIP.main]),
              holds(TIP.develop, TIP['release/M26.test']),
            ],
          }).map((rule) =>
            rule.path === API.branch('main') ? { ...rule, body: { name: 'main', commit: { sha: TIP['release/M26.test'] } } } : rule
          )
        )
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) })

        assert.deepStrictEqual(written(requests), [])
        assert.strictEqual(outputs()['base-sha'], TIP['release/M26.test'])
      })

      it('refuses a merged pull request whose commit the base does not hold', async (t) => {
        const merged = pull({ state: 'closed', merged: true, merge_commit_sha: PULL_MERGED })
        const { github, requests } = await octokitFor(withPullInput({ given: merged }))
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) }),
/^Error: Pull request #42 is merged, but main is at bbbbbbb and does not contain its commit aaaaaaa\. The pull request was squashed or rebased, or main was reset since\. This step only goes on from a merge commit, so finish the release by hand or release another version\. Nothing was merged: main and develop are as they were\.$/
        )
        assert.deepStrictEqual(written(requests), [])
      })

      it('merges the pull request and then into develop, like a run that found the pull request by its branch', async (t) => {
        const after = { status: 201, body: mergeCommit(TAG_COMMIT, [TIP.develop, PULL_MERGED]) }
        const { github, requests } = await octokitFor(
          withPullInput({ merges: [MERGE.main, MERGE.develop, after], extra: [{ method: 'DELETE', path: API.ref(TEMP_AFTER_PULL), status: 204 }] })
        )
        const { core, outputs } = await coreWithOutputs(t)

        await runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) })

        assert.deepStrictEqual(movesAsked(requests), [[{ name: 'refs/heads/develop', beforeOid: TIP.develop, afterOid: TAG_COMMIT }]])
        assert.strictEqual(outputs()['base-sha'], PULL_MERGED)
        assert.ok(!requested(requests).includes(`GET ${API.pulls()}`), requested(requests).join('\n'))
      })

      it('says to start the deploy again, without naming a branch to start it on, when the release conflicts with the base', async (t) => {
        const { github } = await octokitFor(withPullInput({ merges: [MERGE.conflict] }))
        const { core, logged } = await coreWithOutputs(t)

        await assert.rejects(runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) }), /stopped on a conflict/)
        assert.match(logged(), /can be merged\. Then start the deploy again\. Nothing was merged: main and develop are as they were\.$/m)
      })

      it('names the missing permission when the token may not read the pull request', async (t) => {
        const { github } = await octokitFor(
          repositoryWith({ extra: [{ method: 'GET', path: API.pull(PULL_NUMBER), status: 403, body: { message: 'Resource not accessible by integration' } }] })
        )
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) }),
          /^Error: Reading pull request #42 failed \(HTTP 403\): Resource not accessible by integration\. The job needs `pull-requests: read` for that read\. Nothing was merged\.$/
        )
      })

      it('refuses a pull request that was closed without being merged', async (t) => {

        const { github, requests } = await octokitFor(withPullInput({ given: pull({ state: 'closed' }) }))
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) }),
          /Pull request #42 was closed without being merged\. Reopen it, or pass the pull request that replaced it\. Nothing was merged\./
        )
        assert.deepStrictEqual(requested(requests), [`GET ${API.tag}`, `GET ${API.pull(PULL_NUMBER)}`])
      })

      it('refuses a pr that is not a number before asking the API anything', async (t) => {
        for (const value of ['abc', '#42', '4.2', '-1', '0', '42 43']) {
          const { github, requests } = await octokitFor(withPullInput())
          const { core } = await coreWithOutputs(t)

          await assert.rejects(
            runMerge({ github, core, env: mergeEnv({ INPUT_PR: value }) }),
            /is not a pull request number\. Leave pr empty, or pass the number alone, such as 123\. Nothing was merged\./,
            value
          )
          assert.deepStrictEqual(requests, [], value)
        }
      })

      it('names the number when the repository has no such pull request', async (t) => {
        const { github, requests } = await octokitFor(repositoryWith())
        const { core } = await coreWithOutputs(t)

        await assert.rejects(
          runMerge({ github, core, env: mergeEnv({ INPUT_PR: '42' }) }),
          /Pull request #42 was not found in stellarwp\/plugin\. Nothing was merged\./
        )
        assert.deepStrictEqual(written(requests), [])
      })
    })
  })
})
