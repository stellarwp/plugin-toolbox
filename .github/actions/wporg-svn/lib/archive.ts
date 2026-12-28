#!/usr/bin/env bun
/**
 * Inspect a plugin ZIP before extracting anything, then extract it safely.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_ENTRIES = 50_000;
export const MAX_EXPANDED_BYTES = 1024 * 1024 * 1024;
export const MAX_RATIO = 100;
export const MAX_DEPTH = 64;
export const MAX_PATH_BYTES = 1024;

export interface ArchiveLimits {
  maxArchiveBytes: number;
  maxEntries: number;
  maxExpandedBytes: number;
  maxRatio: number;
  maxDepth: number;
  maxPathBytes: number;
}

export const defaultLimits: ArchiveLimits = {
  maxArchiveBytes: MAX_ARCHIVE_BYTES,
  maxEntries: MAX_ENTRIES,
  maxExpandedBytes: MAX_EXPANDED_BYTES,
  maxRatio: MAX_RATIO,
  maxDepth: MAX_DEPTH,
  maxPathBytes: MAX_PATH_BYTES,
};

const NOISE_TOP = "__MACOSX";
const NOISE_NAME = ".DS_Store";
const VCS = new Set([".svn", ".git"]);

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveError";
  }
}

interface ZipEntry {
  createSystem: number;
  flagBits: number;
  compressType: number;
  crc32: number;
  compressedSize: number;
  fileSize: number;
  externalAttr: number;
  localHeaderOffset: number;
  rawName: Buffer;
  extra: Buffer;
}

function readUInt64LE(buf: Buffer, offset: number): number {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ArchiveError("the archive is malformed");
  }
  return Number(val);
}

function parseZipDirectory(buf: Buffer, maxEntries: number): { entries: ZipEntry[]; cdOffset: number } {
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 0xffff);
  for (let at = buf.length - 22; at >= minPos; at--) {
    if (buf.readUInt32LE(at) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(at + 20);
      if (at + 22 + commentLen === buf.length) {
        eocd = at;
        break;
      }
    }
  }
  if (eocd === -1) {
    throw new ArchiveError("the archive is malformed");
  }

  let entryCount = buf.readUInt16LE(eocd + 10);
  let cdSize = buf.readUInt32LE(eocd + 12);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  let expectedCdEnd = eocd;

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || buf.readUInt32LE(loc) !== SIG_ZIP64_LOCATOR) {
      throw new ArchiveError("the archive is malformed");
    }
    const z64Offset = readUInt64LE(buf, loc + 8);
    if (z64Offset + 56 > loc || buf.readUInt32LE(z64Offset) !== SIG_ZIP64_EOCD) {
      throw new ArchiveError("the archive is malformed");
    }
    const z64RecordSize = readUInt64LE(buf, z64Offset + 4);
    if (z64RecordSize < 44 || z64Offset + 12 + z64RecordSize !== loc) {
      throw new ArchiveError("the archive is malformed");
    }
    entryCount = readUInt64LE(buf, z64Offset + 32);
    cdSize = readUInt64LE(buf, z64Offset + 40);
    cdOffset = readUInt64LE(buf, z64Offset + 48);
    expectedCdEnd = z64Offset;
  } else if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === SIG_ZIP64_LOCATOR) {
    const loc = eocd - 20;
    const z64Offset = readUInt64LE(buf, loc + 8);
    if (z64Offset + 56 <= loc && buf.readUInt32LE(z64Offset) === SIG_ZIP64_EOCD) {
      const z64RecordSize = readUInt64LE(buf, z64Offset + 4);
      if (
        z64RecordSize >= 44 &&
        z64Offset + 12 + z64RecordSize === loc &&
        readUInt64LE(buf, z64Offset + 32) === entryCount &&
        readUInt64LE(buf, z64Offset + 40) === cdSize &&
        readUInt64LE(buf, z64Offset + 48) === cdOffset
      ) {
        expectedCdEnd = z64Offset;
      }
    }
  }

  if (entryCount > maxEntries) {
    throw new ArchiveError(`the archive has more than ${maxEntries} entries`);
  }

  if (cdOffset + cdSize !== expectedCdEnd) {
    throw new ArchiveError("the archive is malformed");
  }

  const entries: ZipEntry[] = [];
  let at = cdOffset;
  const end = cdOffset + cdSize;

  for (let i = 0; i < entryCount; i++) {
    if (at + 46 > end || buf.readUInt32LE(at) !== SIG_CENTRAL) {
      throw new ArchiveError("the archive is malformed");
    }
    const versionMadeBy = buf.readUInt16LE(at + 4);
    const flagBits = buf.readUInt16LE(at + 8);
    const compressType = buf.readUInt16LE(at + 10);
    const crc32 = buf.readUInt32LE(at + 16);
    let compressedSize = buf.readUInt32LE(at + 20);
    let fileSize = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const externalAttr = buf.readUInt32LE(at + 38);
    let localHeaderOffset = buf.readUInt32LE(at + 42);

    const headerEnd = at + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > end) {
      throw new ArchiveError("the archive is malformed");
    }

    const rawName = buf.subarray(at + 46, at + 46 + nameLen);
    const extra = buf.subarray(at + 46 + nameLen, at + 46 + nameLen + extraLen);

    const needsZip64 =
      fileSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff;
    if (needsZip64) {
      let extAt = 0;
      let foundZip64 = false;
      while (extAt + 4 <= extra.length) {
        const kind = extra.readUInt16LE(extAt);
        const size = extra.readUInt16LE(extAt + 2);
        if (extAt + 4 + size > extra.length) {
          throw new ArchiveError("the archive is malformed");
        }
        const data = extra.subarray(extAt + 4, extAt + 4 + size);
        extAt += 4 + size;
        if (kind === 0x0001) {
          foundZip64 = true;
          let cursor = 0;
          if (fileSize === 0xffffffff) {
            if (cursor + 8 > data.length) throw new ArchiveError("the archive is malformed");
            fileSize = readUInt64LE(data, cursor);
            cursor += 8;
          }
          if (compressedSize === 0xffffffff) {
            if (cursor + 8 > data.length) throw new ArchiveError("the archive is malformed");
            compressedSize = readUInt64LE(data, cursor);
            cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            if (cursor + 8 > data.length) throw new ArchiveError("the archive is malformed");
            localHeaderOffset = readUInt64LE(data, cursor);
          }
          break;
        }
      }
      if (!foundZip64) {
        throw new ArchiveError("the archive is malformed");
      }
    }

    entries.push({
      createSystem: versionMadeBy >>> 8,
      flagBits,
      compressType,
      crc32,
      compressedSize,
      fileSize,
      externalAttr,
      localHeaderOffset,
      rawName,
      extra,
    });
    at = headerEnd;
  }

  if (at !== end) {
    throw new ArchiveError("the archive is malformed");
  }

  return { entries, cdOffset };
}

function checkControl(name: string): void {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      throw new ArchiveError("an entry name contains a control character");
    }
  }
}

function unicodePaths(extra: Buffer, headerRaw: Buffer): string[] {
  const headerCrc = zlib.crc32(headerRaw) >>> 0;
  const found: string[] = [];
  let at = 0;
  while (at + 4 <= extra.length) {
    const kind = extra.readUInt16LE(at);
    const size = extra.readUInt16LE(at + 2);
    if (at + 4 + size > extra.length) {
      throw new ArchiveError("the archive is malformed");
    }
    const data = extra.subarray(at + 4, at + 4 + size);
    at += 4 + size;
    if (kind !== 0x7075) continue;
    if (data.length < 5) {
      throw new ArchiveError("the archive is malformed");
    }
    const version = data[0];
    const crc = data.readUInt32LE(1);
    if (version === 1 && crc === headerCrc) {
      try {
        found.push(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(5)));
      } catch {
        throw new ArchiveError("an entry name is not UTF-8");
      }
    }
  }
  return found;
}

function decodeEntryName(entry: ZipEntry): string {
  let name: string;
  try {
    name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(entry.rawName);
  } catch {
    throw new ArchiveError("an entry name is not UTF-8");
  }
  checkControl(name);

  for (const other of unicodePaths(entry.extra, entry.rawName)) {
    if (other !== name) {
      throw new ArchiveError("an entry has two different names");
    }
  }
  return name;
}

function checkName(entry: ZipEntry, limits: ArchiveLimits): { name: string; parts: string[]; isDir: boolean } {
  const name = decodeEntryName(entry);
  if (name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new ArchiveError("an entry has an unsafe path");
  }
  if (Buffer.byteLength(name, "utf8") > limits.maxPathBytes) {
    throw new ArchiveError(`an entry path is longer than ${limits.maxPathBytes} bytes`);
  }
  const isDir = name.endsWith("/");
  const stripped = isDir ? name.slice(0, -1) : name;
  const parts = stripped.split("/");
  if (parts.length > limits.maxDepth) {
    throw new ArchiveError(`an entry path is deeper than ${limits.maxDepth} levels`);
  }
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new ArchiveError("an entry has an unsafe path");
  }
  return { name, parts, isDir };
}

function checkType(entry: ZipEntry, isDir: boolean): void {
  if (entry.flagBits & 0x1) {
    throw new ArchiveError("the archive has encrypted entries");
  }
  const kind = (entry.externalAttr >>> 16) & S_IFMT;
  // Hosts that store Unix modes: 3 is Unix, 19 is OS X.
  if ((entry.createSystem === 3 || entry.createSystem === 19) && kind !== 0 && kind !== S_IFREG && kind !== S_IFDIR) {
    throw new ArchiveError("an entry is not a regular file or directory");
  }
  if (kind === S_IFDIR && !isDir) {
    throw new ArchiveError("an entry is not a regular file or directory");
  }
  if (entry.compressType !== 0 && entry.compressType !== 8) {
    throw new ArchiveError("the archive is malformed");
  }
}

function foldPart(part: string): string {
  return part
    .normalize("NFC")
    .replace(/[ßẞ]/g, "ss")
    .split("\u0131")
    .map((seg) => seg.toUpperCase().toLowerCase().replace(/\u03c2/g, "\u03c3"))
    .join("\u0131");
}

interface CheckedEntry {
  entry: ZipEntry;
  parts: string[];
  isDir: boolean;
}

function inspect(
  buf: Buffer,
  entries: ZipEntry[],
  cdOffset: number,
  archiveBytes: number,
  limits: ArchiveLimits,
): CheckedEntry[] {
  if (entries.length > limits.maxEntries) {
    throw new ArchiveError(`the archive has more than ${limits.maxEntries} entries`);
  }

  const kept: CheckedEntry[] = [];
  const spans: Array<{ start: number; end: number }> = [];
  const rawNames = new Set<string>();
  const kinds = new Map<string, "file" | "dir">();
  const spellings = new Map<string, string>();
  let total = 0;

  for (const entry of entries) {
    const { name, parts, isDir } = checkName(entry, limits);
    checkType(entry, isDir);
    const { dataEnd } = checkLocalHeader(buf, entry, cdOffset, name);
    spans.push({ start: entry.localHeaderOffset, end: dataEnd });

    const rawKey = entry.rawName.toString("hex");
    if (rawNames.has(rawKey)) {
      throw new ArchiveError("the archive has a duplicate or ambiguous path");
    }
    rawNames.add(rawKey);

    if (parts[0] === NOISE_TOP || parts[parts.length - 1] === NOISE_NAME) {
      continue;
    }
    if (parts.some((part) => VCS.has(part.toLowerCase()))) {
      throw new ArchiveError("the archive contains version control metadata");
    }

    const folded = parts.map(foldPart);
    for (let depth = 1; depth <= parts.length; depth++) {
      const kind: "file" | "dir" = depth === parts.length && !isDir ? "file" : "dir";
      const key = folded.slice(0, depth).join("\0");
      const spelling = parts.slice(0, depth).join("/");
      const existingKind = kinds.get(key);
      if (existingKind === undefined) {
        kinds.set(key, kind);
        spellings.set(key, spelling);
        if (kinds.size > limits.maxEntries) {
          throw new ArchiveError(`the archive has more than ${limits.maxEntries} files and directories`);
        }
      } else if (spellings.get(key) !== spelling) {
        throw new ArchiveError("the archive has a duplicate or ambiguous path");
      } else if (kind === "file" || existingKind === "file") {
        throw new ArchiveError("the archive has a file/directory conflict");
      }
    }

    total += entry.fileSize;
    kept.push({ entry, parts, isDir });
  }

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i - 1].end > spans[i].start) {
      throw new ArchiveError("the archive is malformed");
    }
  }

  if (total > limits.maxExpandedBytes) {
    throw new ArchiveError(`the archive expands past ${limits.maxExpandedBytes} bytes`);
  }
  if (total > limits.maxRatio * Math.max(archiveBytes, 1)) {
    throw new ArchiveError(`the archive's expansion ratio exceeds ${limits.maxRatio}`);
  }
  return kept;
}

function pluginRoot(kept: CheckedEntry[]): string[] {
  const top = new Set(kept.map((item) => item.parts[0]));
  const topFiles = new Set(
    kept.filter((item) => item.parts.length === 1 && !item.isDir).map((item) => item.parts[0]),
  );

  if (topFiles.has("readme.txt")) {
    return [];
  }
  if (top.size === 1 && topFiles.size === 0) {
    const wrapper = [...top][0];
    if (
      kept.some(
        (item) =>
          !item.isDir && item.parts.length === 2 && item.parts[0] === wrapper && item.parts[1] === "readme.txt",
      )
    ) {
      return [wrapper];
    }
    throw new ArchiveError("the plugin root has no readme.txt");
  }
  throw new ArchiveError(
    "cannot find one plugin root: readme.txt must be at the top level or inside one wrapper directory",
  );
}

function checkLocalHeader(
  buf: Buffer,
  entry: ZipEntry,
  cdOffset: number,
  expectedName?: string,
): { dataStart: number; dataEnd: number } {
  const at = entry.localHeaderOffset;
  if (at + 30 > cdOffset || buf.readUInt32LE(at) !== SIG_LOCAL) {
    throw new ArchiveError("the archive is malformed");
  }
  const localFlags = buf.readUInt16LE(at + 6);
  if (localFlags & 0x1) {
    throw new ArchiveError("the archive has encrypted entries");
  }
  const localCompressType = buf.readUInt16LE(at + 8);
  if (localCompressType !== entry.compressType) {
    throw new ArchiveError("the archive is malformed");
  }
  const localNameLen = buf.readUInt16LE(at + 26);
  const localExtraLen = buf.readUInt16LE(at + 28);
  const localNameEnd = at + 30 + localNameLen;
  if (localNameEnd > cdOffset || localNameLen !== entry.rawName.length) {
    throw new ArchiveError("the archive is malformed");
  }
  if (!buf.subarray(at + 30, localNameEnd).equals(entry.rawName)) {
    throw new ArchiveError("the archive is malformed");
  }
  const dataStart = localNameEnd + localExtraLen;
  if (dataStart > cdOffset) {
    throw new ArchiveError("the archive is malformed");
  }
  if (expectedName !== undefined && localExtraLen > 0) {
    const localExtra = buf.subarray(localNameEnd, dataStart);
    for (const other of unicodePaths(localExtra, entry.rawName)) {
      if (other !== expectedName) {
        throw new ArchiveError("an entry has two different names");
      }
    }
  }
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > cdOffset) {
    throw new ArchiveError("the archive is malformed");
  }
  return { dataStart, dataEnd };
}

function readEntryData(buf: Buffer, entry: ZipEntry, cdOffset: number, remainingBytes: number): Buffer {
  const { dataStart, dataEnd } = checkLocalHeader(buf, entry, cdOffset);

  const compressed = buf.subarray(dataStart, dataEnd);
  let data: Buffer;
  if (entry.compressType === 0) {
    if (compressed.length > remainingBytes) {
      throw new ArchiveError(`the archive expands past ${remainingBytes} bytes`);
    }
    data = compressed;
  } else {
    const cap = Math.min(entry.fileSize, remainingBytes);
    try {
      data = zlib.inflateRawSync(compressed, { maxOutputLength: cap + 1 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_OUT_OF_RANGE") {
        if (entry.fileSize > remainingBytes) {
          throw new ArchiveError("the archive expands past the maximum allowed bytes");
        }
        throw new ArchiveError("the archive is malformed");
      }
      throw new ArchiveError("the archive is malformed");
    }
  }

  if (data.length !== entry.fileSize) {
    throw new ArchiveError("the archive is malformed");
  }
  if ((zlib.crc32(data) >>> 0) !== entry.crc32) {
    throw new ArchiveError("the archive is malformed");
  }
  return data;
}

export function extract(zipPath: string, dest: string, overrides?: Partial<ArchiveLimits>): string {
  const limits: ArchiveLimits = { ...defaultLimits, ...overrides };
  const size = fs.statSync(zipPath).size;
  if (size > limits.maxArchiveBytes) {
    throw new ArchiveError(`the archive is larger than ${limits.maxArchiveBytes} bytes`);
  }

  const realDest = fs.realpathSync(dest);
  const buf = fs.readFileSync(zipPath);
  const { entries, cdOffset } = parseZipDirectory(buf, limits.maxEntries);
  const kept = inspect(buf, entries, cdOffset, size, limits);
  const root = pluginRoot(kept);

  let written = 0;
  for (const { entry, parts, isDir } of kept) {
    const target = path.join(realDest, ...parts);
    const resolved = path.resolve(target);
    if (!resolved.startsWith(realDest + path.sep)) {
      throw new ArchiveError("an entry has an unsafe path");
    }

    if (isDir) {
      fs.mkdirSync(target, { recursive: true });
      if (!fs.realpathSync(target).startsWith(realDest + path.sep)) {
        throw new ArchiveError("an entry has an unsafe path");
      }
      continue;
    }

    const parent = path.dirname(target);
    fs.mkdirSync(parent, { recursive: true });
    const realParent = fs.realpathSync(parent);
    if (realParent !== realDest && !realParent.startsWith(realDest + path.sep)) {
      throw new ArchiveError("an entry has an unsafe path");
    }

    const remaining = limits.maxExpandedBytes - written;
    const data = readEntryData(buf, entry, cdOffset, remaining);
    written += data.length;
    if (written > limits.maxExpandedBytes) {
      throw new ArchiveError(`the archive expands past ${limits.maxExpandedBytes} bytes`);
    }

    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(target, flags, 0o644);
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
  }

  return path.join(realDest, ...root);
}

const USAGE = `Usage:
  archive.ts extract ZIP DEST   extract into the empty directory DEST and print
                                the plugin root (DEST or its one wrapper directory)
`;

function main(argv: string[]): number {
  if (argv.length !== 3 || argv[0] !== "extract") {
    process.stderr.write(USAGE);
    return 2;
  }
  try {
    console.log(extract(argv[1], argv[2]));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${message}\n`);
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
