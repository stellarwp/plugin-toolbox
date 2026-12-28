'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  checkDirectory,
  minimumFromConstraint,
  minimumFromPlatformCheck,
  run,
} = require('../../../.github/actions/check-min-php-platform/check.js')
const { coreWithOutputs } = require('../../support/actions.js')

describe('check-min-php-platform', () => {
  describe('minimumFromConstraint', () => {
    it('normalizes common Composer PHP constraints to major.minor.patch', () => {
      assert.equal(minimumFromConstraint('>=7.4'), '7.4.0')
      assert.equal(minimumFromConstraint('>= 7.4.0'), '7.4.0')
      assert.equal(minimumFromConstraint('^7.4'), '7.4.0')
      assert.equal(minimumFromConstraint('^7.4@stable'), '7.4.0')
      assert.equal(minimumFromConstraint('>=8.1@RC'), '8.1.0')
      assert.equal(minimumFromConstraint('^7.4 || ^8.0'), '7.4.0')
      assert.equal(minimumFromConstraint('^8.0 || ^7.4'), '7.4.0')
      assert.equal(minimumFromConstraint('~7.4.2'), '7.4.2')
      assert.equal(minimumFromConstraint('7.4.*'), '7.4.0')
      assert.equal(minimumFromConstraint('7.4.x'), '7.4.0')
      assert.equal(minimumFromConstraint('7.4.X'), '7.4.0')
      assert.equal(minimumFromConstraint('>=7.4 <8.4'), '7.4.0')
      assert.equal(minimumFromConstraint('>=7'), '7.0.0')
      assert.equal(minimumFromConstraint('8.1 - 8.3'), '8.1.0')
      assert.equal(minimumFromConstraint('>7'), '7.0.1')
      assert.equal(minimumFromConstraint('>7.4'), '7.4.1')
      assert.equal(minimumFromConstraint('>7.4.0'), '7.4.1')
      assert.equal(minimumFromConstraint('>=7.4 !=7.4.0'), '7.4.0')
      assert.equal(minimumFromConstraint('>=7.4 !=7.4'), '7.4.0')
      assert.equal(minimumFromConstraint('>7.4 <8.0 || >=8.1'), '7.4.1')
      assert.throws(() => minimumFromConstraint('>7.4.*'), /Unsupported PHP constraint/)
      assert.throws(() => minimumFromConstraint('>=7.4 !=7.4.*'), /Unsupported PHP exclusion/)
    })

    it('rejects empty constraints', () => {
      assert.throws(() => minimumFromConstraint(''), /no require\.php/)
    })
  })

  describe('minimumFromPlatformCheck', () => {
    it('decodes PHP_VERSION_ID >= and > checks accurately and returns the lowest across OR checks', () => {
      assert.equal(minimumFromPlatformCheck('if (!(PHP_VERSION_ID >= 70400)) {'), '7.4.0')
      assert.equal(minimumFromPlatformCheck('if (!(PHP_VERSION_ID >= 70433)) {'), '7.4.33')
      assert.equal(minimumFromPlatformCheck('if (!(PHP_VERSION_ID >= 80200)) {'), '8.2.0')
      assert.equal(minimumFromPlatformCheck('if (!(PHP_VERSION_ID > 70400)) {'), '7.4.1')
      assert.equal(minimumFromPlatformCheck('if (!(PHP_VERSION_ID > 70000)) {'), '7.0.1')
      assert.equal(
        minimumFromPlatformCheck('if (!(PHP_VERSION_ID >= 80100 || PHP_VERSION_ID >= 70400)) {'),
        '7.4.0',
      )
      assert.equal(
        minimumFromPlatformCheck(
          'if (!((PHP_VERSION_ID > 70400 && PHP_VERSION_ID < 80000) || (PHP_VERSION_ID >= 80100))) {',
        ),
        '7.4.1',
      )
    })
  })

  describe('checkDirectory', () => {
    function makeFixture(t, phpConstraint, platformPhp) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'min-php-'))
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
      fs.writeFileSync(path.join(dir, 'composer.json'), JSON.stringify({ require: { php: phpConstraint } }))
      if (platformPhp !== null) {
        fs.mkdirSync(path.join(dir, 'vendor', 'composer'), { recursive: true })
        fs.writeFileSync(path.join(dir, 'vendor', 'composer', 'platform_check.php'), platformPhp)
      }
      return dir
    }

    it('passes when ^7.4 || ^8.0 matches PHP_VERSION_ID >= 70400', (t) => {
      const dir = makeFixture(t, '^7.4 || ^8.0', '<?php if (!(PHP_VERSION_ID >= 70400)) {}')
      assert.equal(checkDirectory(dir).actual, '7.4.0')
    })

    it('matches Composer 2 generated platform_check.php for >7.4, >7, and != exclusions', (t) => {
      const gtMinor = makeFixture(
        t,
        '>7.4',
        `<?php if (!(PHP_VERSION_ID > 70400)) { $issues[] = 'Your Composer dependencies require a PHP version "> 7.4.0".'; }`,
      )
      assert.equal(checkDirectory(gtMinor).actual, '7.4.1')

      const gtMajor = makeFixture(
        t,
        '>7',
        `<?php if (!(PHP_VERSION_ID > 70000)) { $issues[] = 'Your Composer dependencies require a PHP version "> 7.0.0".'; }`,
      )
      assert.equal(checkDirectory(gtMajor).actual, '7.0.1')

      const excl = makeFixture(
        t,
        '>=7.4 !=7.4.0',
        `<?php if (!(PHP_VERSION_ID >= 70400)) { $issues[] = 'Your Composer dependencies require a PHP version ">= 7.4.0".'; }`,
      )
      assert.equal(checkDirectory(excl).actual, '7.4.0')

      const exclShort = makeFixture(
        t,
        '>=7.4 !=7.4',
        `<?php if (!(PHP_VERSION_ID >= 70400)) { $issues[] = 'Your Composer dependencies require a PHP version ">= 7.4.0".'; }`,
      )
      assert.equal(checkDirectory(exclShort).actual, '7.4.0')
    })

    it('fails when >7.4 drifts to >=7.5.0 in platform_check.php', (t) => {
      const dir = makeFixture(t, '>7.4', '<?php if (!(PHP_VERSION_ID >= 70500)) {}')
      assert.throws(() => checkDirectory(dir), /7\.4\.1.*does not match.*7\.5\.0/)
    })

    it('fails when >=7.4 drifts to 7.4.33 in platform_check.php', (t) => {
      const dir = makeFixture(t, '>=7.4', '<?php if (!(PHP_VERSION_ID >= 70433)) {}')
      assert.throws(() => checkDirectory(dir), /7\.4\.0.*does not match.*7\.4\.33/)
    })

    it('fails when >=7 drifts to 7.4.0 in platform_check.php', (t) => {
      const dir = makeFixture(t, '>=7', '<?php if (!(PHP_VERSION_ID >= 70400)) {}')
      assert.throws(() => checkDirectory(dir), /7\.0\.0.*does not match.*7\.4\.0/)
    })

    it('fails when platform_check.php is missing', (t) => {
      const dir = makeFixture(t, '>=7.4', null)
      assert.throws(() => checkDirectory(dir), /was not generated/)
    })

    it('logs cleanly via run() on match', async (t) => {
      const dir = makeFixture(t, '>=7.4', '<?php if (!(PHP_VERSION_ID >= 70400)) {}')
      const { core, logged } = await coreWithOutputs(t)
      run({ core, env: { INPUT_WORKING_DIRECTORY: dir } })
      assert.match(logged(), /Minimum PHP platform matches/)
    })
  })
})
