'use strict'

/**
 * Compares the minimum PHP version declared in composer.json against
 * vendor/composer/platform_check.php and fails on any mismatch.
 */

const fs = require('node:fs')
const path = require('node:path')

function parseVersionToken(raw) {
  const cleaned = String(raw)
    .trim()
    .replace(/^v/i, '')
    .replace(/@(?:dev|alpha|beta|rc|stable)$/i, '')
  const match = /^(\d+)(?:\.(\d+|[*xX]))?(?:\.(\d+|[*xX]))?(?:\.(\d+|[*xX]))?(?:[-+].*)?$/.exec(cleaned)
  if (!match) {
    return null
  }
  const major = Number.parseInt(match[1], 10)
  const wildMinor = match[2] !== undefined && /^[*xX]$/.test(match[2])
  const wildPatch = match[3] !== undefined && /^[*xX]$/.test(match[3])
  const wildFourth = match[4] !== undefined && /^[*xX]$/.test(match[4])
  const minor = match[2] !== undefined && !wildMinor ? Number.parseInt(match[2], 10) : 0
  const patch = match[3] !== undefined && !wildPatch ? Number.parseInt(match[3], 10) : 0
  return {
    triplet: [major, minor, patch],
    hasWildcard: wildMinor || wildPatch || wildFourth,
  }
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
 * constraint such as `>=7.4`, `^7.4 || ^8.0`, `~7.4.2`, `7.4.*`, `>7.4`, or `>=7.4 !=7.4.0`.
 * Matches Composer 2's platform_check.php lower-bound semantics: `>X` normalizes missing segments
 * to `.0` and allows `X+0.0.1`, while `!=` carries no lower bound in platform_check.php.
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
      const parsed = parseVersionToken(hyphenMatch[1])
      branchLower = parsed ? parsed.triplet : null
    } else {
      const normalized = branch
        .replace(/([<>]=?|!=|[~^=])\s+/g, '$1')
        .split(/[\s,]+/)
        .filter(Boolean)

      for (const token of normalized) {
        if (token.startsWith('<')) {
          continue
        }
        if (token.startsWith('!=')) {
          const excluded = parseVersionToken(token.slice(2))
          if (!excluded || excluded.hasWildcard) {
            throw new Error(`Unsupported PHP exclusion token '${token}' in '${constraint}'.`)
          }
          continue
        }
        if (token.startsWith('>') && !token.startsWith('>=')) {
          const parsed = parseVersionToken(token.slice(1))
          if (!parsed || parsed.hasWildcard) {
            throw new Error(`Unsupported PHP constraint token '${token}' in '${constraint}'.`)
          }
          const [maj, min, pat] = parsed.triplet
          const bumped = [maj, min, pat + 1]
          if (!branchLower || compareTriplet(bumped, branchLower) > 0) {
            branchLower = bumped
          }
          continue
        }

        const stripped = token.replace(/^(>=|==|=|\^|~)/, '')
        const parsed = parseVersionToken(stripped)
        if (!parsed) {
          throw new Error(`Unsupported PHP constraint token '${token}' in '${constraint}'.`)
        }
        if (!branchLower || compareTriplet(parsed.triplet, branchLower) > 0) {
          branchLower = parsed.triplet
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
  let lowest = null
  for (const match of source.matchAll(/PHP_VERSION_ID\s*(>=|>)\s*(\d+)/g)) {
    const op = match[1]
    const id = Number.parseInt(match[2], 10)
    const triplet = [Math.floor(id / 10000), Math.floor((id % 10000) / 100), (id % 100) + (op === '>' ? 1 : 0)]
    if (!lowest || compareTriplet(triplet, lowest) < 0) {
      lowest = triplet
    }
  }
  if (lowest) {
    return formatTriplet(lowest)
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
