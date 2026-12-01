'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')

const { repositoryUrl, branchLink, commitLink } = require('../../.github/lib/github.js')

describe('github', () => {
  describe('links for a job summary', () => {
    it('builds the address of the repository from the server the run is on', () => {
      assert.strictEqual(repositoryUrl({}, { owner: 'stellarwp', repo: 'plugin' }), 'https://github.com/stellarwp/plugin')
      assert.strictEqual(
        repositoryUrl({ GITHUB_SERVER_URL: 'https://github.example.com/' }, { owner: 'stellarwp', repo: 'plugin' }),
        'https://github.example.com/stellarwp/plugin'
      )
    })

    it('links a branch by its name, keeping the slashes of the name in the address', () => {
      assert.strictEqual(
        branchLink('https://github.com/stellarwp/plugin', 'release/M26.test'),
        '[release/M26.test](https://github.com/stellarwp/plugin/tree/release/M26.test)'
      )
      assert.strictEqual(branchLink('https://github.com/o/r', 'fix/a b'), '[fix/a b](https://github.com/o/r/tree/fix/a%20b)')
    })

    it('links a commit by its first seven characters', () => {
      assert.strictEqual(
        commitLink('https://github.com/stellarwp/plugin', '0123456789abcdef0123456789abcdef01234567'),
        '[0123456](https://github.com/stellarwp/plugin/commit/0123456789abcdef0123456789abcdef01234567)'
      )
    })
  })
})
