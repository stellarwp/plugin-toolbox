'use strict'

/**
 * Compares the minimum PHP version declared in composer.json against
 * vendor/composer/platform_check.php and fails on any mismatch.
 */

const fs = require('node:fs')
const path = require('node:path')

function parseTriplet(raw) {
  const cleaned = String(raw).trim().replace(/^v/i, '')
  const match = /^(\d+)(?:\.(\d+|\*))?(?:\.(\d+|\*))?(?:[-+].*)?$/.exec(cleaned)
  if (!match) {
    return null
  }
  const major = Number.parseInt(match[1], 10)
  const minor = match[2] === undefined || match[2] === '*' ? 0 : Number.parseInt(match[2], 10)
  const patch = match[3] === undefined || match[3] === '*' ? 0 : Number.parseInt(match[3], 10)
  return [major, minor, patch]
}

function compareTriplet(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

function formatTriplet(t) {
  return `${t[0]}.${t[1]}.${t[2]}`
}

/**
 * Extracts the normalized lower-bound PHP version (`major.minor.patch`) from a Composer version
 * constraint such as `>=7.4`, `^7.4 || ^8.0`, `~7.4.2`, `7.4.*`, or `>=7.4 <8.4`.
 *
 * @param {string} constraint
 * @returns {string}
 */
function minimumFromConstraint(constraint) {
  const text = String(constraint ?? '').trim()
  if (!text) {
    throw new Error('composer.json has no require.php constraint.')
  }

  const orBranches = text.split(/\|\|?/).map((part) => part.trim()).filter(Boolean)
  let overallMin = null

  for (const branch of orBranches) {
    const hyphenMatch = /^([^\s]+)\s+-\s+([^\s]+)$/.exec(branch)
    let branchLower = null

    if (hyphenMatch) {
      branchLower = parseTriplet(hyphenMatch[1])
    } else {
      const normalized = branch
        .replace(/([<>]=?|!=|[~^=])\s+/g, '$1')
        .split(/[\s,]+/)
        .filter(Boolean)

      for (const token of normalized) {
        if (token.startsWith('<') || token.startsWith('!=')) {
          continue
        }
        if (token.startsWith('>') && !token.startsWith('>=')) {
          const base = parseTriplet(token.slice(1))
          if (!base) {
            throw new Error(`Unsupported PHP constraint token '${token}' in '${constraint}'.`)
          }
          const bumped = [base[0], base[1], base[2] + 1]
          if (!branchLower || compareTriplet(bumped, branchLower) > 0) {
            branchLower = bumped
          }
          continue
        }

        const stripped = token.replace(/^(>=|==|=|\^|~)/, '')
        const triplet = parseTriplet(stripped)
        if (!triplet) {
          throw new Error(`Unsupported PHP constraint token '${token}' in '${constraint}'.`)
        }
        if (!branchLower || compareTriplet(triplet, branchLower) > 0) {
          branchLower = triplet
        }
      }
    }

    if (!branchLower) {
      throw new Error(`Could not determine minimum PHP version from constraint '${constraint}'.`)
    }
    if (!overallMin || compareTriplet(branchLower, overallMin) < 0) {
      overallMin = branchLower
    }
  }

  return formatTriplet(overallMin)
}

/**
 * Extracts the minimum PHP version enforced by `vendor/composer/platform_check.php`.
 *
 * @param {string} source
 * @returns {string}
 */
function minimumFromPlatformCheck(source) {
  const idMatch = /PHP_VERSION_ID\s*>=\s*(\d+)/.exec(source)
  if (idMatch) {
    const id = Number.parseInt(idMatch[1], 10)
    const major = Math.floor(id / 10000)
    const minor = Math.floor((id % 10000) / 100)
    const patch = id % 100
    return `${major}.${minor}.${patch}`
  }

  const msgMatch = /require a PHP version\s+"([^"]+)"/i.exec(source)
  if (msgMatch) {
    return minimumFromConstraint(msgMatch[1])
  }

  throw new Error('Could not find minimum PHP version in vendor/composer/platform_check.php.')
}

function checkDirectory(dir) {
  const composerPath = path.join(dir, 'composer.json')
  const platformPath = path.join(dir, 'vendor', 'composer', 'platform_check.php')

  if (!fs.existsSync(composerPath)) {
    throw new Error(`composer.json not found at ${composerPath}.`)
  }
  if (!fs.existsSync(platformPath)) {
    throw new Error(`vendor/composer/platform_check.php was not generated at ${platformPath}.`)
  }

  const composer = JSON.parse(fs.readFileSync(composerPath, 'utf8'))
  const desiredRaw = composer?.require?.php ?? ''
  const desired = minimumFromConstraint(desiredRaw)
  const actual = minimumFromPlatformCheck(fs.readFileSync(platformPath, 'utf8'))

  if (desired !== actual) {
    throw new Error(
      `The minimum PHP version in composer.json (${desiredRaw} -> ${desired}) does not match vendor/composer/platform_check.php (${actual}).`,
    )
  }

  return { desiredRaw, desired, actual }
}

function run({ core, env }) {
  const dir = path.resolve(env.INPUT_WORKING_DIRECTORY || '.')
  const { desiredRaw, desired, actual } = checkDirectory(dir)
  core.info(`Minimum PHP platform matches: composer.json (${desiredRaw} -> ${desired}) == platform_check.php (${actual}).`)
}

module.exports = { run, checkDirectory, minimumFromConstraint, minimumFromPlatformCheck }
