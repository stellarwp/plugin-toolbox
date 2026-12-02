'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert')

const { zipEntries, zipFileStart } = require('../../.github/lib/zip.js')
const { zipOf } = require('../support/zip.js')

/** Two files, the second long enough to show where a read stops. */
const FILES = { 'my-plugin/readme.txt': 'Stable tag: 4.17.0\n', 'my-plugin/my-plugin.php': `<?php\n// Plugin Name: Mine\n${'// filler\n'.repeat(50)}` }

/**
 * The start of each file of a zip, by name.
 *
 * @param {Buffer} zip    The archive.
 * @param {number} length How many bytes of each file to read.
 *
 * @returns {object} What `zipFileStart` returned for each entry of `zipEntries`.
 */
function starts(zip, length = 8192) {
  return Object.fromEntries(zipEntries(zip).map((entry) => [entry.name, zipFileStart(zip, entry, length)]))
}

describe('zip', () => {
  describe('zipEntries', () => {
    it('lists the files in the order of the archive', () => {
      assert.deepStrictEqual(
        zipEntries(zipOf(FILES)).map((entry) => entry.name),
        ['my-plugin/readme.txt', 'my-plugin/my-plugin.php']
      )
    })

    it('finds the directory of a zip with an archive comment, as git archive writes it', () => {
      const commented = zipOf(FILES, { comment: '3870a4f0d1c2b3a4958677665544332211009988' })

      assert.deepStrictEqual(starts(commented), FILES)
    })

    it('lists nothing for bytes that are not a zip', () => {
      assert.strictEqual(zipEntries(Buffer.from('PK\u0003\u0004 not a zip')), null)
      assert.strictEqual(zipEntries(Buffer.alloc(0)), null)
    })

    it('lists nothing for a zip64 archive', () => {
      const zip64 = zipOf(FILES)
      // What `zip -fz` writes: the offset of the directory is in another record, and this marker
      // takes its place in the end record.
      zip64.writeUInt32LE(0xffffffff, zip64.length - 22 + 16)

      assert.strictEqual(zipEntries(zip64), null)
    })
  })

  describe('zipFileStart', () => {
    it('reads a file that is compressed and one that is stored', () => {
      assert.deepStrictEqual(starts(zipOf(FILES)), FILES)
      assert.deepStrictEqual(starts(zipOf(FILES, { deflate: false })), FILES)
    })

    it('reads a file whose sizes come after the data, as a streamed zip has them', () => {
      assert.deepStrictEqual(starts(zipOf(FILES, { descriptors: true })), FILES)
    })

    it('returns no more than the length asked for', () => {
      assert.strictEqual(starts(zipOf(FILES), 5)['my-plugin/my-plugin.php'], '<?php')
    })

    it('reads nothing from a file compressed with a method other than deflate', () => {
      // Under the method number of bzip2, neither the file as it is nor its deflated bytes are
      // read: taking them as stored or as deflated would return the file.
      assert.deepStrictEqual(Object.values(starts(zipOf(FILES, { deflate: false, method: 12 }))), [null, null])
      assert.deepStrictEqual(Object.values(starts(zipOf(FILES, { deflate: true, method: 12 }))), [null, null])
    })

    it('reads nothing from data that does not inflate', () => {
      // Stored bytes under the method number of deflate.
      const broken = zipOf(FILES, { deflate: false, method: 8 })

      assert.deepStrictEqual(Object.values(starts(broken)), [null, null])
    })
  })
})
