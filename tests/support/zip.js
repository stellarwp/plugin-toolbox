'use strict'

/**
 * Builds zips in memory for the tests of the actions that read one.
 */

const zlib = require('node:zlib')

/**
 * Builds a zip in memory, as `zip` writes it: a local header and the data per file, then the
 * central directory and its end record.
 *
 * @param {object}  files               File contents by path inside the zip.
 * @param {object}  options
 * @param {boolean} options.deflate     Whether the files are compressed (method 8) or stored (method 0).
 * @param {boolean} options.descriptors Whether the sizes come after the data, as a tool that writes
 *                                      to a stream leaves them: the local header holds zeros.
 * @param {string}  options.comment     The archive comment, written after the end record.
 * @param {number}  options.method      The compression method the headers name, when it is not the
 *                                      one the data was written with.
 *
 * @returns {Buffer} The zip.
 */
function zipOf(files, { deflate = true, descriptors = false, comment = '', method = deflate ? 8 : 0 } = {}) {
  const locals = []
  const directory = []
  let offset = 0

  for (const [name, contents] of Object.entries(files)) {
    const raw = Buffer.from(contents)
    const data = deflate ? zlib.deflateRawSync(raw) : raw
    const file = Buffer.from(name)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(descriptors ? 8 : 0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(descriptors ? 0 : data.length, 18)
    local.writeUInt32LE(descriptors ? 0 : raw.length, 22)
    local.writeUInt16LE(file.length, 26)
    locals.push(local, file, data)

    const descriptor = Buffer.alloc(descriptors ? 16 : 0)
    if (descriptors) {
      descriptor.writeUInt32LE(0x08074b50, 0)
      descriptor.writeUInt32LE(data.length, 8)
      descriptor.writeUInt32LE(raw.length, 12)
      locals.push(descriptor)
    }

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(descriptors ? 8 : 0, 8)
    entry.writeUInt16LE(method, 10)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(raw.length, 24)
    entry.writeUInt16LE(file.length, 28)
    entry.writeUInt32LE(offset, 42)
    directory.push(entry, file)

    offset += 30 + file.length + data.length + descriptor.length
  }

  const central = Buffer.concat(directory)
  const note = Buffer.from(comment)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(note.length, 20)

  return Buffer.concat([...locals, central, end, note])
}

module.exports = { zipOf }
