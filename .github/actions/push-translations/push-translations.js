'use strict'

/**
 * Checks what the push-translations action was given, before anything is sent to the translations
 * server, and names the file the import output is written to.
 *
 * The later steps of action.yml copy the POT with rsync and run `wp glotpress import-originals`
 * over ssh. The rsync action builds a shell command from its inputs, and the import is a remote
 * shell command, so every value that reaches either one has to match an allow-list first. Those
 * steps use the outputs set here, never the raw inputs, except ssh-key, which is only ever a key.
 *
 * readInputs is pure, so a test can call it with an environment.
 */

const crypto = require('node:crypto')
const path = require('node:path')

const { readPluginHeader } = require('../../lib/plugin-header.js')
const { readWorkingDirectory } = require('../../lib/workspace.js')

/** What was not done, to close every error message. */
const WHAT = 'Nothing was sent to the translations server.'

/**
 * One part of a path: letters, digits, `.`, `_` and `-`, not starting with `.` or `-`. So no part
 * is `..`, a hidden file or a command option, and none holds a space or a shell metacharacter.
 */
const PART = '[A-Za-z0-9_][A-Za-z0-9._-]*'

/** One or more parts joined by `/`. */
const PARTS = `${PART}(?:/${PART})*`

/**
 * What each input has to match, and how to say what it is. The first capture group is the value
 * the action uses, so a trailing `/` is dropped. `secret` keeps the value out of the message.
 */
const RULES = {
  project: {
    pattern: new RegExp(`^(${PARTS})$`),
    shape: 'a GlotPress project path, such as my-plugin or my-brand/my-plugin',
  },
  'pot-path': {
    pattern: new RegExp(`^((?:${PART}/)*${PART}\\.pot)$`),
    shape: 'the path of a .pot file relative to the checkout, such as languages/my-plugin.pot',
  },
  'remote-folder': {
    pattern: new RegExp(`^(${PARTS})/?$`),
    shape: 'a folder name under pot-location, such as my-brand',
  },
  'site-directory': {
    pattern: new RegExp(`^(/?${PARTS})/?$`),
    shape: 'a directory on the server, absolute or relative to the home of user, such as translations.stellarwp.com/html/',
  },
  'result-url': {
    pattern: new RegExp(`^(https://[A-Za-z0-9][A-Za-z0-9.-]*(?:/${PART})*)/?$`),
    shape: 'an https URL of a folder, with no query, such as https://translations.stellarwp.com/bot-output/',
  },
  host: {
    pattern: /^([A-Za-z0-9][A-Za-z0-9.-]*)$/,
    shape: 'a host name or an IPv4 address',
    secret: true,
  },
  user: {
    pattern: new RegExp(`^(${PART})$`),
    shape: 'a user name',
    secret: true,
  },
  'pot-location': {
    pattern: new RegExp(`^(/${PARTS})/?$`),
    shape: 'an absolute directory on the server, such as /home/user/pots/',
    secret: true,
  },
  // Only handed to the rsync and ssh actions as a key, never part of a command: any text will do.
  'ssh-key': { pattern: /^([\s\S]+)$/, shape: 'a private key', secret: true },
}

/** A build id: 32 lowercase hex characters. */
const BUILD_ID = /^[a-f0-9]{32}$/

/**
 * Reads one input and checks it against its rule.
 *
 * @param {object} env  The environment, holding the inputs as `INPUT_*`.
 * @param {string} name The input's name, as action.yml spells it.
 *
 * @throws {Error} When the value is empty or does not match.
 *
 * @returns {string} The value the action uses.
 */
function readInput(env, name) {
  const { pattern, shape, secret } = RULES[name]
  const value = String(env[`INPUT_${name.toUpperCase().replace(/-/g, '_')}`] ?? '').trim()

  if (value === '') {
    throw new Error(`${name} is empty. Pass ${shape}. ${WHAT}`)
  }

  const match = pattern.exec(value)
  if (!match) {
    // A value from a secret is masked in the log anyway, but is not repeated here either.
    throw new Error(`${name} ${secret ? '' : `'${value}' `}is not ${shape}. ${WHAT}`)
  }

  return match[1]
}

/**
 * Reads `working-directory`: where the repository is checked out. Empty is the workspace.
 *
 * The copy step runs in a container that sees only the workspace, and builds a shell command from
 * the POT's path. So the checkout has to be inside the workspace, and its path from there is
 * checked like the other paths.
 *
 * @param {object} env The environment, holding `INPUT_WORKING_DIRECTORY` and `GITHUB_WORKSPACE`.
 *
 * @throws {Error} When it is not a directory, is outside the workspace, or is not plain names.
 *
 * @returns {{dir: string|undefined, prefix: string}} The checkout, and what goes before a path
 *          relative to it to make the path relative to the workspace: empty, or ending in `/`.
 */
function readCheckout(env) {
  const given = String(env.INPUT_WORKING_DIRECTORY ?? '').trim()
  if (given === '') {
    return { dir: env.GITHUB_WORKSPACE, prefix: '' }
  }

  // The step runs in the workspace, like every step of a composite action.
  const workspace = env.GITHUB_WORKSPACE || process.cwd()
  const dir = readWorkingDirectory(given, { base: workspace, what: WHAT })
  const relative = path.relative(workspace, dir).split(path.sep).join('/')

  if (relative !== '' && !new RegExp(`^${PARTS}$`).test(relative)) {
    throw new Error(
      `working-directory '${given}' is not a directory inside the workspace, such as plugin: each part of its ` +
        `path takes letters, digits, ., _ and -, and does not start with . or -. ${WHAT}`
    )
  }

  return { dir, prefix: relative === '' ? '' : `${relative}/` }
}

/**
 * Where the POT is when `pot-path` is empty: `<Domain Path>/<Text Domain>.pot`, from the header of
 * the plugin file at the top of the checkout. The result is checked like a given `pot-path`.
 *
 * @param {string|undefined} dir The checkout; undefined when `GITHUB_WORKSPACE` is not set.
 *
 * @throws {Error} When no plugin file is found, or its header has no Text Domain or Domain Path.
 *
 * @returns {string} The POT's path, relative to the checkout.
 */
function defaultPotPath(dir) {
  const pass = `Pass pot-path. ${WHAT}`
  if (!dir) {
    throw new Error(`pot-path is empty and GITHUB_WORKSPACE is not set, so no plugin header can be read. ${pass}`)
  }
  const header = readPluginHeader(dir)

  if (header === null) {
    throw new Error(`pot-path is empty and no PHP file at the top of the checkout has a Plugin Name header. ${pass}`)
  }
  if (!header.textDomain) {
    throw new Error(`pot-path is empty and ${header.file} has no Text Domain header. ${pass}`)
  }
  // `Domain Path: /` names the plugin's root, which comes back empty once its slashes are dropped.
  if (!header.domainPath) {
    throw new Error(`pot-path is empty and ${header.file} has no Domain Path header, or it names the plugin's root. ${pass}`)
  }

  return `${header.domainPath}/${header.textDomain}.pot`
}

/**
 * Checks every input and builds the values the later steps use.
 *
 * @param {object} env     The environment, holding the inputs as `INPUT_*`.
 * @param {string} buildId What makes the output file's name unique. Random by default; a test
 *                         passes its own.
 *
 * @throws {Error} When an input, or the build id, is refused.
 *
 * @returns {Object<string, string>} The step's outputs, by name.
 */
function readInputs(env, buildId = crypto.randomBytes(16).toString('hex')) {
  const { dir, prefix } = readCheckout(env)
  const withPot = { ...env, INPUT_POT_PATH: String(env.INPUT_POT_PATH ?? '').trim() || defaultPotPath(dir) }
  const read = Object.fromEntries(Object.keys(RULES).map((name) => [name, readInput(withPot, name)]))

  if (!BUILD_ID.test(buildId)) {
    throw new Error(`The build id is not 32 hex characters. ${WHAT}`)
  }

  const potFile = read['pot-path'].split('/').pop()
  const remotePath = `${read['pot-location']}/${read['remote-folder']}/`
  const resultFile = `${potFile.slice(0, -'.pot'.length)}-${buildId}`

  // The later steps connect with host and user as checked here, trimmed. ssh-key is not returned:
  // it is handed to those steps as a key, never placed in a command.
  return {
    project: read.project,
    // Relative to the workspace, which is where the copy step reads it from.
    'pot-path': `${prefix}${read['pot-path']}`,
    host: read.host,
    user: read.user,
    'remote-path': remotePath,
    'remote-pot': `${remotePath}${potFile}`,
    'site-directory': read['site-directory'],
    'result-file': resultFile,
    'result-url': `${read['result-url']}/${resultFile}`,
  }
}

/**
 * Runs the check and sets the outputs.
 *
 * @param {object} options
 * @param {object} options.core The @actions/core toolkit, for the mask and the outputs.
 * @param {object} options.env  The environment, holding the inputs as `INPUT_*`.
 *
 * @throws {Error} When an input is refused.
 *
 * @returns {Promise<void>}
 */
async function runPushTranslations({ core, env }) {
  const outputs = readInputs(env)

  // The build id makes the import output's public address. Masked before any output carries it,
  // so the runner prints *** in its place in every later log line, the env of the ssh steps
  // included. It is not written to the job summary either.
  core.setSecret(outputs['result-file'].slice(-32))

  for (const [name, value] of Object.entries(outputs)) {
    core.setOutput(name, value)
  }
}

/**
 * Reads what the import printed back from the site, and sets it as the `glotpress-result` output.
 *
 * The URL was built by the check step from checked values. It is checked again for https here,
 * since the request is made with whatever this step is handed.
 *
 * @param {object}   options
 * @param {object}   options.core      The @actions/core toolkit, for the output and the summary.
 * @param {object}   options.env       The environment, holding `RESULT_URL`.
 * @param {Function} options.fetchImpl The fetch to use, the runtime's by default.
 *
 * @throws {Error} When the URL is not https, or the site does not answer 200.
 *
 * @returns {Promise<void>}
 */
async function runReadResult({ core, env, fetchImpl = globalThis.fetch }) {
  const url = String(env.RESULT_URL ?? '')

  if (!url.startsWith('https://')) {
    throw new Error('The import output has no https URL to be read from. The import ran, and its output was not read.')
  }

  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(60000) })

  if (!response.ok) {
    throw new Error(
      `Reading the import output answered ${response.status}. The import ran, and its output was not read.`
    )
  }

  const result = (await response.text()).trim()

  core.setOutput('glotpress-result', result)
  await core.summary.addHeading('Results from GlotPress', 2).addCodeBlock(result).write()
}

module.exports = { runPushTranslations, runReadResult, readInputs }
