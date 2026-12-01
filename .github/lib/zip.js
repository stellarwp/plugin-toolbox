'use strict'

/**
 * Reading a zip from its bytes, shared by the toolbox actions. Loaded by a path relative to each
 * action's directory, like versions.js.
 *
 * It reads what an action needs to look inside a build: the names of the files and the start of one
 * of them. It does not read every zip. A zip64 archive and a file compressed with a method other
 * than stored or deflated return null, and the caller decides what that means.
 */

const zlib = require('node:zlib')

/** The signatures of the zip records the reader walks. */
const END_OF_DIRECTORY = 0x06054b50
const DIRECTORY_ENTRY = 0x02014b50
const LOCAL_HEADER = 0x04034b50

/** The most a file may inflate to before its start is taken. */
const INFLATE_LIMIT = 5 * 1024 * 1024

/**
 * Lists the files of a zip from its central directory, the index at the end of the archive.
 *
 * @param {Buffer} zip The archive.
 *
 * @returns {Array<{name: string, method: number, size: number, offset: number}>|null} Each file's
 *          name, compression method, compressed size and the offset of its local header. Null when
 *          the bytes are not a zip this reader walks: no directory, or a zip64 archive.
 */
function zipEntries(zip) {
  // The end record is the last 22 bytes, or sits before a comment of at most 65535.
  let end = -1
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === END_OF_DIRECTORY) {
      end = at
      break
    }
  }

  if (end === -1) {
    return null
  }

  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  if (count === 0xffff || at === 0xffffffff) {
    return null
  }

  const entries = []
  for (let index = 0; index < count; index++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== DIRECTORY_ENTRY) {
      return null
    }

    const nameLength = zip.readUInt16LE(at + 28)
    entries.push({
      name: zip.toString('utf8', at + 46, at + 46 + nameLength),
      method: zip.readUInt16LE(at + 10),
      size: zip.readUInt32LE(at + 20),
      offset: zip.readUInt32LE(at + 42),
    })
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }

  return entries
}

/**
 * Reads the first bytes of one file of a zip.
 *
 * @param {Buffer} zip    The archive.
 * @param {object} entry  One of `zipEntries`.
 * @param {number} length How many bytes of the file to return.
 *
 * @returns {string|null} The start of the file as text, or null when it cannot be read: a method
 *                        other than stored or deflated, or data that does not inflate.
 */
function zipFileStart(zip, entry, length) {
  const at = entry.offset
  if (at + 30 > zip.length || zip.readUInt32LE(at) !== LOCAL_HEADER) {
    return null
  }

  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28)
  const data = zip.subarray(start, start + entry.size)

  // Stored (0) and deflated (8) are the two methods this reads.
  if (entry.method !== 0 && entry.method !== 8) {
    return null
  }

  try {
    const file = entry.method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: INFLATE_LIMIT })

    return file.subarray(0, length).toString('utf8')
  } catch {
    return null
  }
}

module.exports = { zipEntries, zipFileStart }
