import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArchiveError, type ArchiveLimits, extract } from "../../.github/actions/wporg-svn/lib/archive.ts";
import {
  type FileContent,
  type ZipEntrySpec,
  buildZipBuffer,
  makeZipWithUnicodeEntry,
  patchName,
  writeFileRel,
} from "./support.ts";

const PLUGIN: Record<string, string> = {
  "readme.txt": "=== X ===\nStable tag: 1.1\n\nShort.\n",
  "fixture.php": "<?php\n/*\n * Plugin Name: X\n * Version: 1.1\n */\n",
};

const S_IFLNK = 0o120000;
const S_IFIFO = 0o010000;
const S_IFCHR = 0o020000;
const S_IFBLK = 0o060000;
const S_IFSOCK = 0o140000;

function writeZip(
  zipPath: string,
  entries: Record<string, FileContent | ZipEntrySpec> | Array<[string, FileContent | ZipEntrySpec]>,
  compress: "deflated" | "stored" = "deflated",
): string {
  const list = Array.isArray(entries) ? entries : Object.entries(entries);
  fs.writeFileSync(zipPath, buildZipBuffer(list, compress));
  return zipPath;
}

function setFlagBits(zipPath: string, bits: number, on = true): void {
  const blob = Buffer.from(fs.readFileSync(zipPath));
  const markers: Array<[Buffer, number]> = [
    [Buffer.from("PK\x03\x04", "latin1"), 6],
    [Buffer.from("PK\x01\x02", "latin1"), 8],
  ];
  for (const [sig, offset] of markers) {
    let start = blob.indexOf(sig);
    while (start !== -1) {
      const at = start + offset;
      const flags = blob.readUInt16LE(at);
      blob.writeUInt16LE(on ? flags | bits : flags & ~bits, at);
      start = blob.indexOf(sig, start + 4);
    }
  }
  fs.writeFileSync(zipPath, blob);
}

describe("wporg-svn archive", () => {
  let tmp: string;
  let zipPath: string;
  let dest: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wporg-archive-")));
    zipPath = path.join(tmp, "plugin.zip");
    dest = path.join(tmp, "out");
    fs.mkdirSync(dest);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function extractEntries(
    entries: Record<string, FileContent | ZipEntrySpec> | Array<[string, FileContent | ZipEntrySpec]>,
    overrides?: Partial<ArchiveLimits>,
  ): string {
    writeZip(zipPath, entries);
    return extract(zipPath, dest, overrides);
  }

  function assertRejected(
    entries: Record<string, FileContent | ZipEntrySpec> | Array<[string, FileContent | ZipEntrySpec]>,
    pattern: RegExp,
    overrides?: Partial<ArchiveLimits>,
  ): void {
    let caught: unknown;
    try {
      extractEntries(entries, overrides);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ArchiveError);
    expect((caught as Error).message).toMatch(pattern);
    expect(fs.readdirSync(dest)).toEqual([]);
    expect(fs.readdirSync(tmp).sort()).toEqual(["out", "plugin.zip"]);
  }

  function read(...parts: string[]): Buffer {
    return fs.readFileSync(path.join(...parts));
  }

  test("flat archive", () => {
    const entries: Record<string, FileContent> = {
      ...PLUGIN,
      ".htaccess": "deny",
      "sub dir/a@b.txt": "x",
      "deep/er/empty.txt": "",
      "assets/": Buffer.alloc(0),
    };
    const root = extractEntries(entries);
    expect(root).toBe(dest);
    expect(read(root, ".htaccess")).toEqual(Buffer.from("deny"));
    expect(read(root, "sub dir", "a@b.txt")).toEqual(Buffer.from("x"));
    expect(read(root, "deep", "er", "empty.txt")).toEqual(Buffer.alloc(0));
    expect(fs.statSync(path.join(root, "assets")).isDirectory()).toBe(true);
  });

  test("single wrapper directory of any name", () => {
    const entries: Record<string, string> = {};
    for (const [k, v] of Object.entries(PLUGIN)) {
      entries[`whatever-name/${k}`] = v;
    }
    const root = extractEntries(entries);
    expect(root).toBe(path.join(dest, "whatever-name"));
    expect(read(root, "readme.txt")).toEqual(Buffer.from(PLUGIN["readme.txt"]));
  });

  test("ignores documented packaging noise", () => {
    const entries: Record<string, string> = {
      "__MACOSX/w/._readme.txt": "junk",
      "w/.DS_Store": "junk",
      ".DS_Store": "junk",
    };
    for (const [k, v] of Object.entries(PLUGIN)) {
      entries[`w/${k}`] = v;
    }
    const root = extractEntries(entries);
    expect(root).toBe(path.join(dest, "w"));
    expect(fs.readdirSync(dest).sort()).toEqual(["w"]);
    expect(fs.readdirSync(root)).not.toContain(".DS_Store");
  });

  test("rejects multiple roots", () => {
    const entries: Record<string, string> = {};
    for (const [k, v] of Object.entries(PLUGIN)) {
      entries[`a/${k}`] = v;
      entries[`b/${k}`] = v;
    }
    assertRejected(entries, /plugin root/);
  });

  test("rejects deep wrappers", () => {
    const entries: Record<string, string> = {};
    for (const [k, v] of Object.entries(PLUGIN)) {
      entries[`a/b/${k}`] = v;
    }
    assertRejected(entries, /readme\.txt/);
  });

  test("rejects unrelated siblings of a wrapper", () => {
    const entries: Record<string, string> = { LICENSE: "gpl" };
    for (const [k, v] of Object.entries(PLUGIN)) {
      entries[`w/${k}`] = v;
    }
    assertRejected(entries, /plugin root/);
  });

  test("rejects missing readme", () => {
    assertRejected({ "fixture.php": PLUGIN["fixture.php"] }, /plugin root/);
  });

  test("rejects readme directory", () => {
    assertRejected({ "readme.txt/x": "x", "fixture.php": "x" }, /plugin root/);
  });

  test("rejects traversal and absolute paths", () => {
    for (const name of [
      "../evil.php",
      "a/../../evil.php",
      "/abs/evil.php",
      "C:/evil.php",
      "a\\..\\evil.php",
      "a/./b.php",
      "a//b.php",
      "./b.php",
    ]) {
      assertRejected({ ...PLUGIN, [name]: "x" }, /unsafe path/);
    }
  });

  test("rejects control characters", () => {
    for (const name of ["a\nb.txt", "a\x7fb.txt", "a\x1bb.txt", "a\x85b.txt"]) {
      assertRejected({ ...PLUGIN, [name]: "x" }, /control character/);
    }
  });

  test("rejects NUL in names", () => {
    writeZip(zipPath, { ...PLUGIN, "evil.php#.txt": "x" });
    patchName(zipPath, "evil.php#.txt", Buffer.from("evil.php\0.txt", "latin1"));
    expect(() => extract(zipPath, dest)).toThrow(/control character/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects duplicates and ambiguous spellings", () => {
    const pairs: Array<[string, string]> = [
      ["README.TXT", "readme.txt"],
      ["Dir/a.txt", "dir/b.txt"],
      ["caf\u00e9.txt", "cafe\u0301.txt"],
      ["STRA\u1e9eE.txt", "Stra\u00dfe.txt"],
      ["assets/\u03c3.txt", "assets/\u03c2.txt"],
      ["assets/\u039f\u0394\u039f\u03a3.txt", "assets/\u03bf\u03b4\u03bf\u03c2.txt"],
      ["assets/s.txt", "assets/\u017f.txt"],
      ["assets/fi.txt", "assets/\ufb01.txt"],
      ["a", "a/b.txt"],
    ];
    for (const [first, second] of pairs) {
      assertRejected({ ...PLUGIN, [first]: "1", [second]: "2" }, /duplicate|conflict/);
    }
    const root = extractEntries({ ...PLUGIN, "assets/i.txt": "latin-i", "assets/\u0131.txt": "dotless-i" });
    expect(read(root, "assets/i.txt")).toEqual(Buffer.from("latin-i"));
    expect(read(root, "assets/\u0131.txt")).toEqual(Buffer.from("dotless-i"));
  });

  test("preserves leading UTF-8 BOM in filenames instead of silently stripping it", () => {
    const bomName = "\ufeffreadme.txt";
    const root = extractEntries({ ...PLUGIN, [bomName]: "bom-file" });
    expect(read(root, bomName)).toEqual(Buffer.from("bom-file"));
    expect(read(root, "readme.txt")).toEqual(Buffer.from(PLUGIN["readme.txt"]));
  });

  test("rejects central directory with lowered entry count leaving trailing CD bytes", () => {
    writeZip(zipPath, { ...PLUGIN, "extra.txt": "hidden" });
    const blob = Buffer.from(fs.readFileSync(zipPath));
    const eocd = blob.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
    expect(eocd).toBeGreaterThan(-1);
    blob.writeUInt16LE(2, eocd + 8);
    blob.writeUInt16LE(2, eocd + 10);
    fs.writeFileSync(zipPath, blob);
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects central directory with both entry count and cdSize reduced to hide a trailing file", () => {
    writeZip(zipPath, { ...PLUGIN, "style.css": "body{}" });
    const blob = Buffer.from(fs.readFileSync(zipPath));
    const eocd = blob.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
    expect(eocd).toBeGreaterThan(-1);
    const cdOffset = blob.readUInt32LE(eocd + 16);
    const thirdHeader = blob.lastIndexOf(Buffer.from("PK\x01\x02", "latin1"), eocd);
    expect(thirdHeader).toBeGreaterThan(cdOffset);
    blob.writeUInt16LE(2, eocd + 8);
    blob.writeUInt16LE(2, eocd + 10);
    blob.writeUInt32LE(thirdHeader - cdOffset, eocd + 12);
    fs.writeFileSync(zipPath, blob);
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects entry whose compressed data overlaps the next local header", () => {
    writeZip(zipPath, { ...PLUGIN, "extra.txt": "payload" });
    const blob = Buffer.from(fs.readFileSync(zipPath));
    const eocd = blob.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
    const cdOffset = blob.readUInt32LE(eocd + 16);
    const origCompSize = blob.readUInt32LE(cdOffset + 20);
    blob.writeUInt32LE(origCompSize + 10, cdOffset + 20);
    fs.writeFileSync(zipPath, blob);
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects entry whose compressed data extends into the central directory", () => {
    writeZip(zipPath, PLUGIN);
    const blob = Buffer.from(fs.readFileSync(zipPath));
    const eocd = blob.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
    const cdOffset = blob.readUInt32LE(eocd + 16);
    const lastCd = blob.lastIndexOf(Buffer.from("PK\x01\x02", "latin1"), eocd);
    expect(lastCd).toBeGreaterThanOrEqual(cdOffset);
    const origCompSize = blob.readUInt32LE(lastCd + 20);
    blob.writeUInt32LE(origCompSize + 8, lastCd + 20);
    fs.writeFileSync(zipPath, blob);
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects mismatched local and central directory filenames", () => {
    writeZip(zipPath, { ...PLUGIN, "main.php": "<?php echo 1;" });
    const blob = Buffer.from(fs.readFileSync(zipPath));
    const localIdx = blob.indexOf(Buffer.from("main.php", "utf8"));
    expect(localIdx).toBeGreaterThan(-1);
    Buffer.from("test.php", "utf8").copy(blob, localIdx);
    fs.writeFileSync(zipPath, blob);
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects truncated extra field records", () => {
    const truncatedExtra = Buffer.from([0x75, 0x70, 0x20, 0x00, 0x01, 0x00]);
    writeZip(zipPath, { ...PLUGIN, "x.txt": { data: "x", extra: truncatedExtra } });
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects conflicting local-only Unicode Path extra field", () => {
    const targetName = Buffer.from("plain.php", "utf8");
    const unicodeField = Buffer.alloc(4 + 5 + Buffer.byteLength("other.php"));
    unicodeField.writeUInt16LE(0x7075, 0);
    unicodeField.writeUInt16LE(5 + Buffer.byteLength("other.php"), 2);
    unicodeField.writeUInt8(1, 4);
    unicodeField.writeUInt32LE(require("node:zlib").crc32(targetName) >>> 0, 5);
    Buffer.from("other.php", "utf8").copy(unicodeField, 9);

    writeZip(zipPath, { ...PLUGIN, "plain.php": { data: "<?php echo 1;", extra: unicodeField } });
    const blob = Buffer.from(fs.readFileSync(zipPath));
    // Clear the central directory extra field so ONLY the local header carries the conflicting 0x7075 field.
    const cdStart = blob.lastIndexOf(Buffer.from("PK\x01\x02", "latin1"));
    expect(cdStart).toBeGreaterThan(-1);
    const cdNameLen = blob.readUInt16LE(cdStart + 28);
    const cdExtraLen = blob.readUInt16LE(cdStart + 30);
    expect(cdExtraLen).toBe(unicodeField.length);
    const eocdPos = blob.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
    const cdSize = blob.readUInt32LE(eocdPos + 12);
    const patched = Buffer.concat([
      blob.subarray(0, cdStart + 46 + cdNameLen),
      blob.subarray(cdStart + 46 + cdNameLen + cdExtraLen, eocdPos),
      blob.subarray(eocdPos),
    ]);
    patched.writeUInt16LE(0, cdStart + 30);
    patched.writeUInt32LE(cdSize - cdExtraLen, patched.length - 22 + 12);
    fs.writeFileSync(zipPath, patched);
    expect(() => extract(zipPath, dest)).toThrow(/two different names/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects deflated entry whose uncompressed bytes exceed declared file size", () => {
    writeZip(zipPath, { ...PLUGIN, "lying.txt": "A".repeat(4096) }, "deflated");
    const blob = Buffer.from(fs.readFileSync(zipPath));
    const cdStart = blob.lastIndexOf(Buffer.from("PK\x01\x02", "latin1"));
    blob.writeUInt32LE(10, cdStart + 24);
    fs.writeFileSync(zipPath, blob);
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
  });

  test("rejects exact duplicate entries", () => {
    const list: Array<[string, FileContent]> = [
      ...Object.entries(PLUGIN),
      ["readme.txt", "again"],
    ];
    assertRejected(list, /duplicate/);
  });

  test("rejects symlinks and special files", () => {
    for (const host of [3, 19]) {
      for (const kind of [S_IFLNK, S_IFIFO, S_IFCHR, S_IFBLK, S_IFSOCK]) {
        assertRejected(
          { ...PLUGIN, link: { data: "/etc/passwd", mode: kind | 0o777, host } },
          /not a regular file/,
        );
      }
    }
  });

  test("rejects VCS metadata", () => {
    for (const name of [".svn/entries", "w/.git/config", ".git", "x/.SVN/wc.db"]) {
      assertRejected({ ...PLUGIN, [name]: "x" }, /version control/);
    }
  });

  test("keeps VCS lookalikes", () => {
    const root = extractEntries({ ...PLUGIN, ".gitignore": "x", ".svnignore": "y", "git/x": "z" });
    expect(read(root, ".gitignore")).toEqual(Buffer.from("x"));
  });

  test("rejects encrypted entries", () => {
    writeZip(zipPath, PLUGIN);
    setFlagBits(zipPath, 0x1, true);
    expect(() => extract(zipPath, dest)).toThrow(/encrypted/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("rejects malformed archives", () => {
    fs.writeFileSync(zipPath, "this is not a zip file at all");
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
  });

  test("rejects truncated archives", () => {
    writeZip(zipPath, PLUGIN);
    const size = fs.statSync(zipPath).size;
    fs.truncateSync(zipPath, Math.floor(size / 2));
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
  });

  test("rejects corrupt content", () => {
    writeZip(zipPath, PLUGIN, "stored");
    const blob = Buffer.from(fs.readFileSync(zipPath));
    const at = blob.indexOf("Stable tag");
    expect(at).toBeGreaterThan(-1);
    blob[at] ^= 0xff;
    fs.writeFileSync(zipPath, blob);
    expect(() => extract(zipPath, dest)).toThrow(/malformed/);
  });

  test("unflagged UTF-8 names keep their spelling", () => {
    writeZip(zipPath, { ...PLUGIN, "caf\u00e9/na\u00efve.txt": "x", "\u65e5\u672c.txt": "y" });
    setFlagBits(zipPath, 0x800, false);
    const root = extract(zipPath, dest);
    expect(read(root, "caf\u00e9", "na\u00efve.txt")).toEqual(Buffer.from("x"));
    expect(read(root, "\u65e5\u672c.txt")).toEqual(Buffer.from("y"));
  });

  test("UTF-8 names from Info-ZIP keep their spelling", () => {
    if (!Bun.which("zip")) return;
    const source = path.join(tmp, "src");
    for (const [name, data] of Object.entries({
      ...PLUGIN,
      "caf\u00e9/na\u00efve.txt": "x",
      "\u65e5\u672c.txt": "y",
    })) {
      writeFileRel(path.join(source, "plugin"), name, data);
    }
    const proc = Bun.spawnSync(["zip", "-qr", zipPath, "plugin"], { cwd: source });
    expect(proc.exitCode).toBe(0);
    const root = extract(zipPath, dest);
    expect(read(root, "caf\u00e9", "na\u00efve.txt")).toEqual(Buffer.from("x"));
    expect(read(root, "\u65e5\u672c.txt")).toEqual(Buffer.from("y"));
  });

  test("flagged UTF-8 names keep their spelling", () => {
    const root = extractEntries({ ...PLUGIN, "caf\u00e9.php": "x" });
    expect(read(root, "caf\u00e9.php")).toEqual(Buffer.from("x"));
  });

  test("a unicode path field that agrees is accepted", () => {
    fs.writeFileSync(zipPath, makeZipWithUnicodeEntry(PLUGIN, Buffer.from("caf\u00e9.php", "utf8"), ["caf\u00e9.php"]));
    const root = extract(zipPath, dest);
    expect(read(root, "caf\u00e9.php")).toEqual(Buffer.from("z"));
  });

  test("a unicode path field that disagrees is rejected", () => {
    for (const header of ["caf\u00e9.php", "plain.php"]) {
      fs.writeFileSync(zipPath, makeZipWithUnicodeEntry(PLUGIN, Buffer.from(header, "utf8"), ["other.php"]));
      expect(() => extract(zipPath, dest)).toThrow(/two different names/);
      expect(fs.readdirSync(dest)).toEqual([]);
    }
  });

  test("every unicode path field must agree", () => {
    for (const names of [
      ["caf\u00e9.php", "other.php"],
      ["other.php", "caf\u00e9.php"],
    ]) {
      fs.writeFileSync(zipPath, makeZipWithUnicodeEntry(PLUGIN, Buffer.from("caf\u00e9.php", "utf8"), names));
      expect(() => extract(zipPath, dest)).toThrow(/two different names/);
      expect(fs.readdirSync(dest)).toEqual([]);
    }
  });

  test("repeated agreeing unicode path fields are accepted", () => {
    fs.writeFileSync(
      zipPath,
      makeZipWithUnicodeEntry(PLUGIN, Buffer.from("caf\u00e9.php", "utf8"), ["caf\u00e9.php", "caf\u00e9.php"]),
    );
    const root = extract(zipPath, dest);
    expect(read(root, "caf\u00e9.php")).toEqual(Buffer.from("z"));
  });

  test("a stale unicode path field is ignored", () => {
    fs.writeFileSync(
      zipPath,
      makeZipWithUnicodeEntry(PLUGIN, Buffer.from("caf\u00e9.php", "utf8"), ["other.php"], { crc: 0 }),
    );
    const root = extract(zipPath, dest);
    expect(fs.readdirSync(root).sort()).toEqual(["caf\u00e9.php", ...Object.keys(PLUGIN)].sort());
    expect(read(root, "caf\u00e9.php")).toEqual(Buffer.from("z"));
  });

  test("names that are not UTF-8 are rejected", () => {
    writeZip(zipPath, { ...PLUGIN, "cafX.txt": "x" });
    patchName(zipPath, "cafX.txt", Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]));
    expect(() => extract(zipPath, dest)).toThrow(/not UTF-8/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  test("path depth and length limits", () => {
    const okRoot = extractEntries({ ...PLUGIN, [`${"d/".repeat(63)}f.txt`]: "x" });
    expect(read(okRoot, ...Array(63).fill("d"), "f.txt")).toEqual(Buffer.from("x"));

    for (const name of [`${"d/".repeat(64)}f.txt`, `${"d/".repeat(4000)}f.txt`, Array(6).fill("a".repeat(200)).join("/")]) {
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest);
      assertRejected({ ...PLUGIN, [name]: "x" }, /deeper than 64 levels|longer than 1024 bytes/);
    }
  });

  test("implicit parent directories count toward the limit", () => {
    const entries = { ...PLUGIN, "b/a/a/a/a/a/x.txt": "" };
    assertRejected(entries, /more than 8 files and directories/, { maxEntries: 8 });
    extractEntries(entries, { maxEntries: 9 });
  });

  test("shared parent directories count once", () => {
    const root = extractEntries({ ...PLUGIN, "d/a.txt": "1", "d/b.txt": "2" }, { maxEntries: 5 });
    expect(read(root, "d", "b.txt")).toEqual(Buffer.from("2"));
  });

  test("entry count limit", () => {
    const entries: Record<string, string> = { ...PLUGIN };
    for (let i = 0; i < 5; i++) entries[`f${i}.txt`] = "x";
    assertRejected(entries, /entries/, { maxEntries: 6 });
  });

  test("expanded size limit", () => {
    assertRejected({ ...PLUGIN, "big.bin": crypto.randomBytes(4096) }, /expands/, { maxExpandedBytes: 4096 });
  });

  test("expansion ratio limit", () => {
    assertRejected({ ...PLUGIN, "zeros.bin": Buffer.alloc(1024 * 1024) }, /ratio/);
  });

  test("archive size limit", () => {
    writeZip(zipPath, PLUGIN);
    expect(() => extract(zipPath, dest, { maxArchiveBytes: 10 })).toThrow(/larger/);
  });
});
