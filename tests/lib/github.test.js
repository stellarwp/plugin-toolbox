'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')

const { repositoryUrl, markdownLink, codeSpan, branchLink, commitLink } = require('../../.github/lib/github.js')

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

    it('keeps a parenthesis of the branch name from closing the address of the link', () => {
      assert.strictEqual(
        branchLink('https://github.com/o/r', 'release/M26.test)'),
        '[release/M26.test)](https://github.com/o/r/tree/release/M26.test%29)'
      )
      assert.strictEqual(branchLink('https://github.com/o/r', 'fix/(scope)'), '[fix/(scope)](https://github.com/o/r/tree/fix/%28scope%29)')
    })

    it('shows a branch name with Markdown in it as it is written', () => {
      assert.strictEqual(branchLink('https://github.com/o/r', 'fix/a]b'), '[fix/a\\]b](https://github.com/o/r/tree/fix/a%5Db)')
      assert.strictEqual(branchLink('https://github.com/o/r', 'feature/_wip_'), '[feature/\\_wip\\_](https://github.com/o/r/tree/feature/_wip_)')
    })

    it('writes a link whose text and address cannot end it early', () => {
      assert.strictEqual(markdownLink('a*b [c]', 'https://example.com/x(1)'), '[a\\*b \\[c\\]](https://example.com/x%281%29)')
      assert.strictEqual(markdownLink('plain 1.2.3', 'https://example.com/v'), '[plain 1.2.3](https://example.com/v)')
    })

    it('shows an entity and a strikethrough in the text as they are written', () => {
      assert.strictEqual(branchLink('https://github.com/o/r', 'fix/&copy;'), '[fix/\\&copy;](https://github.com/o/r/tree/fix/%26copy%3B)')
      assert.strictEqual(markdownLink('a~~b~~', 'https://example.com/v'), '[a\\~\\~b\\~\\~](https://example.com/v)')
    })

    it('writes a code span that shows the backticks of its text', () => {
      assert.strictEqual(codeSpan('plugin.zip'), '`plugin.zip`')
      assert.strictEqual(codeSpan('plugin-**debug**.zip'), '`plugin-**debug**.zip`')
      assert.strictEqual(codeSpan('plugin-`debug`.zip'), '``plugin-`debug`.zip``')
      assert.strictEqual(codeSpan('a``b.zip'), '```a``b.zip```')
      // A backtick at either end would join the delimiter: a space on each side keeps it apart,
      // and Markdown drops the pair.
      assert.strictEqual(codeSpan('`a`.zip'), '`` `a`.zip ``')
      assert.strictEqual(codeSpan('a`'), '`` a` ``')
    })

    it('links a commit by its first seven characters', () => {
      assert.strictEqual(
        commitLink('https://github.com/stellarwp/plugin', '0123456789abcdef0123456789abcdef01234567'),
        '[0123456](https://github.com/stellarwp/plugin/commit/0123456789abcdef0123456789abcdef01234567)'
      )
    })
  })
})
