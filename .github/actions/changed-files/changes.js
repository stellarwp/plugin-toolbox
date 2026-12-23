'use strict'

/**
 * Decides whether a pull request changes files a workflow cares about.
 *
 * decide is pure, so a test covers every branch of the decision. run reads the environment the
 * action manifest built, lists the pull request's files through the API and sets the `changed`
 * and `groups` outputs.
 */

const { globToRegExp } = require('../../lib/glob.js')
const { lines } = require('../../lib/inputs.js')

/** The API stops listing a pull request's files at this many. */
const FILES_API_LIMIT = 3000

const DEFAULT_API_TIMEOUT_MS = 30_000

const NEVER_EXCLUDED_GITHUB_PHP_RE = /(?:^|\/)\.github\/.*\.php$/is

/**
 * Parses a `groups` input string (JSON object or simple YAML mapping) into `{ name: string[] }`.
 *
 * @param {string|object|undefined} raw
 *
 * @returns {Record<string, string[]>}
 */
function parseGroups(raw) {
  if (!raw) {
    return Object.create(null)
  }

  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return normalizeGroupsObject(raw)
  }

  const trimmed = String(raw).trim()
  if (!trimmed) {
    return Object.create(null)
  }

  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed, (_key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const clean = Object.create(null)
        for (const [k, v] of Object.entries(value)) {
          clean[k] = v
        }
        return clean
      }
      return value
    })
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('groups JSON must be an object mapping group names to glob arrays')
    }
    return normalizeGroupsObject(parsed)
  }

  const result = Object.create(null)
  let current = null

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const withoutComment = stripYamlInlineComment(rawLine)
    if (!withoutComment.trim()) {
      continue
    }

    const itemMatch = /^\s*-\s+(.*)$/.exec(withoutComment)
    if (itemMatch) {
      if (current === null) {
        throw new Error(`Unexpected list item before a group name: ${rawLine.trim()}`)
      }
      const value = stripYamlQuotes(itemMatch[1].trim())
      if (value) {
        result[current].push(value)
      }
      continue
    }

    const keyMatch = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(withoutComment)
    if (!keyMatch) {
      throw new Error(`Invalid groups line: ${rawLine.trim()}`)
    }

    current = keyMatch[1]
    const rest = keyMatch[2].trim()
    if (!rest || rest === '|') {
      result[current] = []
    } else if (rest === '[]') {
      result[current] = []
    } else if (rest.startsWith('[')) {
      const arr = JSON.parse(rest)
      if (!Array.isArray(arr)) {
        throw new Error(`Group '${current}' must be a list of globs`)
      }
      result[current] = arr.map((v) => String(v).trim()).filter(Boolean)
    } else {
      result[current] = [stripYamlQuotes(rest)]
    }
  }

  return result
}

function stripYamlInlineComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1
        continue
      }
      if (ch === '"') {
        quote = null
      }
      continue
    }
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1
        continue
      }
      if (ch === "'") {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

function stripYamlQuotes(value) {
  if (
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2) ||
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
  ) {
    return value.slice(1, -1)
  }
  return value
}

function normalizeGroupsObject(obj) {
  const out = Object.create(null)
  for (const name of Object.keys(obj)) {
    const value = obj[name]
    if (Array.isArray(value)) {
      out[name] = value.map((v) => String(v).trim()).filter(Boolean)
    } else if (typeof value === 'string') {
      out[name] = lines(value)
    } else if (value === null || value === undefined) {
      out[name] = []
    } else {
      throw new Error(`Group '${name}' must be an array of globs or newline-separated string`)
    }
  }
  return out
}

function compileGlobs(globs) {
  const include = []
  const exclude = []

  for (const raw of globs) {
    if (raw.startsWith('!')) {
      const pattern = raw.slice(1).trim()
      if (pattern) {
        exclude.push(globToRegExp(pattern))
      }
    } else if (raw) {
      include.push(globToRegExp(raw))
    }
  }

  return { include, exclude }
}

function matchesCompiled(file, compiled) {
  const included =
    compiled.include.length === 0 || compiled.include.some((pattern) => pattern.test(file))

  if (!included) {
    return false
  }

  if (NEVER_EXCLUDED_GITHUB_PHP_RE.test(file)) {
    return true
  }

  return !compiled.exclude.some((pattern) => pattern.test(file))
}

function allGroups(groupNames, value) {
  const out = Object.create(null)
  for (const name of groupNames) {
    out[name] = value
  }
  return out
}

function normalizeListed(listed) {
  if (Array.isArray(listed)) {
    return { paths: listed, entryCount: listed.length }
  }
  return {
    paths: listed.paths ?? [],
    entryCount: typeof listed.entryCount === 'number' ? listed.entryCount : (listed.paths ?? []).length,
  }
}

/**
 * Applies the rules to one event.
 *
 * @param {object}   options
 * @param {string}   options.eventName         The event that started the run.
 * @param {string[]} [options.globs]           The `changed-files` globs. None means always run.
 * @param {Record<string, string[]>} [options.groups] Named glob groups.
 * @param {number}   options.changedCount      How many files the pull request changes.
 * @param {string}   options.caller            Path of the caller workflow file in its repository.
 * @param {Function} options.listFiles         Resolves to every file name the pull request touches,
 *                                             or `{ paths, entryCount }`.
 *
 * @returns {Promise<{changed: boolean, groups: Record<string, boolean>, reason: string, warn?: boolean}>}
 */
async function decide({ eventName, globs = [], groups = {}, changedCount = 0, caller = '', listFiles }) {
  const groupNames = Object.keys(groups)
  const hasGroups = groupNames.length > 0

  if (eventName !== 'pull_request') {
    return { changed: true, groups: allGroups(groupNames, true), reason: '' }
  }

  if (!hasGroups && globs.length === 0) {
    return { changed: true, groups: {}, reason: '' }
  }

  // A bigger pull request cannot be judged from a list that stops short.
  if (changedCount >= FILES_API_LIMIT) {
    return {
      changed: true,
      groups: allGroups(groupNames, true),
      reason: `The pull request changes ${changedCount} files, more than the files API lists, so it counts as changed.`,
    }
  }

  let listed
  try {
    listed = normalizeListed(await listFiles())
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      changed: true,
      groups: allGroups(groupNames, true),
      warn: true,
      reason: `Failed to list pull request files (${detail}); failing open so checks still run.`,
    }
  }

  if (listed.entryCount >= FILES_API_LIMIT || (changedCount > 0 && listed.entryCount < changedCount)) {
    return {
      changed: true,
      groups: allGroups(groupNames, true),
      warn: true,
      reason: `The files API returned ${listed.entryCount} of ${changedCount || FILES_API_LIMIT} files; failing open so checks still run.`,
    }
  }

  const files = listed.paths

  if (caller && files.includes(caller)) {
    return {
      changed: true,
      groups: allGroups(groupNames, true),
      reason: `Matched: ${caller} (the workflow itself)`,
    }
  }

  const groupResults = Object.create(null)
  const matchedReasons = []

  if (hasGroups) {
    for (const name of groupNames) {
      const rawGlobs = groups[name]
      if (rawGlobs.length === 0) {
        groupResults[name] = true
        matchedReasons.push(`${name} (always)`)
        continue
      }
      const compiled = compileGlobs(rawGlobs)
      const hit = files.find((file) => matchesCompiled(file, compiled))
      groupResults[name] = Boolean(hit)
      if (hit) {
        matchedReasons.push(`${name}: ${hit}`)
      }
    }
  }

  let topChanged = false
  if (globs.length > 0) {
    const compiled = compileGlobs(globs)
    const hit = files.find((file) => matchesCompiled(file, compiled))
    if (hit) {
      topChanged = true
      matchedReasons.unshift(hit)
    }
  }

  const anyGroupChanged = Object.values(groupResults).some(Boolean)
  const changed = topChanged || anyGroupChanged

  if (changed) {
    return {
      changed: true,
      groups: groupResults,
      reason: `Matched: ${matchedReasons.join(', ')}`,
    }
  }

  return {
    changed: false,
    groups: groupResults,
    reason: 'No matching files changed, so nothing counts as changed.',
  }
}

function withTimeout(fn, ms) {
  const controller = new AbortController()
  let timer
  return Promise.race([
    fn(controller.signal),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error(`timed out after ${ms}ms`))
      }, ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

/**
 * Reads the environment, decides and writes the `changed` and `groups` outputs.
 *
 * @param {object} github  An Octokit, as actions/github-script supplies it.
 * @param {object} core    The @actions/core toolkit, for the log and the output.
 * @param {object} env     The environment the action manifest put its inputs in.
 * @param {object} [opts]  Optional settings (`apiTimeoutMs`).
 *
 * @returns {Promise<void>} Resolves once the outputs are set.
 */
async function run({ github, core, env, opts = {} }) {
  const [owner, repo] = env.REPOSITORY.split('/')
  const timeoutMs = opts.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS

  // In a called workflow this is the caller's file, whatever it is named.
  const caller = (env.WORKFLOW_REF ?? '').replace(`${env.REPOSITORY}/`, '').replace(/@.*$/, '')
  const parsedGroups = parseGroups(env.INPUT_GROUPS)

  const { changed, groups, reason, warn } = await decide({
    eventName: env.EVENT_NAME,
    globs: lines(env.INPUT_CHANGED_FILES),
    groups: parsedGroups,
    changedCount: Number(env.PR_CHANGED_FILES || 0),
    caller,
    listFiles: async () => {
      const files = await withTimeout(
        (signal) =>
          github.paginate(github.rest.pulls.listFiles, {
            owner,
            repo,
            pull_number: Number(env.PR_NUMBER),
            per_page: 100,
            request: { signal },
          }),
        timeoutMs,
      )

      return {
        entryCount: files.length,
        paths: files.flatMap((file) => [file.filename, file.previous_filename].filter(Boolean)),
      }
    },
  })

  if (reason) {
    if (warn) {
      core.warning(reason, { title: 'Changed files' })
    } else if (changed) {
      core.info(reason)
    } else {
      core.notice(reason, { title: 'Changed files' })
    }
  }

  core.setOutput('changed', String(changed))
  core.setOutput('groups', JSON.stringify(groups))
}

module.exports = { run, decide, parseGroups, FILES_API_LIMIT, DEFAULT_API_TIMEOUT_MS }
