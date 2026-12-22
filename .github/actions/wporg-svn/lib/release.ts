#!/usr/bin/env bun
/**
 * Release metadata: numeric versions, the readme Stable Tag, the plugin header.
 *
 * Usage:
 *   release.ts version V            exit 0 when V is a numeric version
 *   release.ts compare A B          print lt, eq or gt
 *   release.ts equivalents V        print the stdin lines numerically equal to V
 *   release.ts stable-tag README    print the readme's Stable Tag value
 *   release.ts plugin-version DIR   print the Version header of DIR's plugin file
 *
 * Errors go to stderr without echoing file contents, and exit 1.
 */

import fs from "node:fs";
import path from "node:path";

const VERSION_RE = /^[0-9]+(?:\.[0-9]+)*$/;

// WordPress reads plugin headers from the first 8 KiB only (get_file_data).
const HEADER_BYTES = 8192;

// Header names the wordpress.org readme parser recognises (class-parser.php).
const README_HEADERS = new Set([
  "tested",
  "tested up to",
  "requires",
  "requires at least",
  "requires php",
  "tags",
  "contributors",
  "donate link",
  "stable tag",
  "license",
  "license uri",
]);

// PCRE's \R, which the readme parser splits lines on.
const NEWLINES_UTF8 = /\r\n|[\n\x0b\x0c\r\x85\u2028\u2029]/;
const NEWLINES_BYTES = /\r\n|[\n\x0b\x0c\r\x85]/;

export class ReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseError";
  }
}

export function isVersion(value: string): boolean {
  return VERSION_RE.test(value);
}

function versionKey(value: string): Array<[number, string]> {
  if (!isVersion(value)) {
    throw new ReleaseError("not a numeric version");
  }
  // Compare digit strings by (length, text) after dropping leading zeros:
  // arbitrary precision without Number overflow.
  return value.split(".").map((part) => {
    const trimmed = part.replace(/^0+/, "") || "0";
    return [trimmed.length, trimmed];
  });
}

export function compare(left: string, right: string): -1 | 0 | 1 {
  const a = versionKey(left);
  const b = versionKey(right);
  const width = Math.max(a.length, b.length);
  while (a.length < width) a.push([1, "0"]);
  while (b.length < width) b.push([1, "0"]);

  for (let i = 0; i < width; i++) {
    const [lenA, txtA] = a[i];
    const [lenB, txtB] = b[i];
    if (lenA !== lenB) return lenA > lenB ? 1 : -1;
    if (txtA !== txtB) return txtA > txtB ? 1 : -1;
  }
  return 0;
}

export function equivalents(version: string, names: string[]): string[] {
  return names.filter((name) => isVersion(name) && compare(name, version) === 0);
}

function phpEmpty(value: string): boolean {
  return value === "" || value === "0";
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function stripChars(value: string, chars: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start])) start++;
  while (end > start && chars.includes(value[end - 1])) end--;
  return value.slice(start, end);
}

function readmeHeader(line: string, onlyValid = false): [string, string] | null {
  const colon = line.indexOf(":");
  if (colon === -1 || line.startsWith("#") || line.startsWith("=")) {
    return null;
  }
  const key = asciiLower(stripChars(line.slice(0, colon), " \t*-\r\n"));
  if (onlyValid && !README_HEADERS.has(key)) {
    return null;
  }
  return [key, line.slice(colon + 1)];
}

export function stableTag(data: Uint8Array): string {
  let bytes = data;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bytes = bytes.subarray(3);
  }
  if (
    bytes.length >= 2 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
  ) {
    throw new ReleaseError("readme.txt is UTF-16; only UTF-8 is supported");
  }

  let encoding: "utf8" | "latin1";
  let lines: string[];
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    encoding = "utf8";
    lines = text.split(NEWLINES_UTF8);
  } catch {
    const text = Buffer.from(bytes).toString("latin1");
    encoding = "latin1";
    lines = text.split(NEWLINES_BYTES);
  }

  let index = 0;
  const hasMore = () => index < lines.length;
  const peek = () => lines[index];
  const popLeft = () => lines[index++];
  const pushLeft = (line: string) => {
    lines[--index] = line;
  };

  function firstNonWhitespace(): string {
    while (hasMore()) {
      const line = popLeft();
      if (!phpEmpty(stripChars(line, " \t\n\r\0\x0b"))) {
        return line;
      }
    }
    return "";
  }

  // Title line, unless the readme starts straight with a header field.
  let line = firstNonWhitespace();
  let name = stripChars(line, "#= \t\0\x0b");
  if (readmeHeader(line, true)) {
    pushLeft(line);
    name = "";
  }
  if (hasMore() && stripChars(peek(), "=-") === "") {
    popLeft();
  }
  if (asciiLower(name) === "plugin name") {
    line = firstNonWhitespace();
    if (Buffer.byteLength(line, encoding) >= 50 || readmeHeader(line, true)) {
      pushLeft(line);
    }
  }

  const found: string[] = [];
  line = firstNonWhitespace();
  let lastBlank = false;
  while (true) {
    const header = readmeHeader(line);
    if (header === null) {
      if (!phpEmpty(line)) {
        break; // The short description: the header section is over.
      }
      lastBlank = true;
    } else {
      const [key, value] = header;
      if (key === "stable tag") {
        found.push(value);
      } else if (!README_HEADERS.has(key) && lastBlank) {
        break;
      }
      lastBlank = false;
    }
    if (!hasMore()) {
      break;
    }
    line = popLeft();
  }

  if (found.length === 0) {
    throw new ReleaseError("readme.txt has no Stable Tag field in its header");
  }
  if (found.length > 1) {
    throw new ReleaseError(`readme.txt has ${found.length} Stable Tag fields in its header`);
  }
  return stripChars(found[0], " \t");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pluginHeaders(data: string, name: string): string[] {
  const pattern = new RegExp(`^(?:[ \\t]*<\\?php)?[ \\t/*#@]*${escapeRegExp(name)}:(.*)$`, "gmi");
  const values: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(data)) !== null) {
    const raw = match[1];
    const cleaned = stripChars(raw.replace(/\s*(?:\*\/|\?>).*/, ""), " \t\n\r\0\x0b");
    values.push(phpEmpty(raw) ? "" : cleaned);
  }
  return values;
}

function readFirstBytes(filePath: string, limit: number): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(limit);
    const bytesRead = fs.readSync(fd, buf, 0, limit, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

export function pluginVersion(root: string): string {
  const plugins: string[] = [];
  for (const entry of fs.readdirSync(root).sort()) {
    if (!entry.endsWith(".php")) continue;
    const fullPath = path.join(root, entry);
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) continue;

    const raw = readFirstBytes(fullPath, HEADER_BYTES);
    const text = raw.toString("latin1").replace(/\r/g, "\n");
    const names = pluginHeaders(text, "Plugin Name");
    if (!names.some((value) => !phpEmpty(value))) continue;
    if (names.length > 1) {
      throw new ReleaseError(`a root PHP file has ${names.length} Plugin Name headers`);
    }
    plugins.push(text);
  }

  if (plugins.length === 0) {
    throw new ReleaseError("no root PHP file has a Plugin Name header");
  }
  if (plugins.length > 1) {
    throw new ReleaseError(`${plugins.length} root PHP files have a Plugin Name header`);
  }

  const versions = pluginHeaders(plugins[0], "Version");
  if (versions.length > 1) {
    throw new ReleaseError(`the plugin file has ${versions.length} Version headers`);
  }
  if (versions.length === 0 || phpEmpty(versions[0])) {
    throw new ReleaseError("the plugin file has no Version header");
  }
  const version = versions[0];
  if (!isVersion(version)) {
    throw new ReleaseError("the plugin Version header is not a numeric version");
  }
  return version;
}

const USAGE = `Usage:
  release.ts version V            exit 0 when V is a numeric version
  release.ts compare A B          print lt, eq or gt
  release.ts equivalents V        print the stdin lines numerically equal to V
  release.ts stable-tag README    print the readme's Stable Tag value
  release.ts plugin-version DIR   print the Version header of DIR's plugin file
`;

async function main(argv: string[]): Promise<number> {
  const [command = "", ...args] = argv;
  try {
    if (command === "version" && args.length === 1) {
      return isVersion(args[0]) ? 0 : 1;
    }
    if (command === "compare" && args.length === 2) {
      const cmp = compare(args[0], args[1]);
      console.log(cmp < 0 ? "lt" : cmp > 0 ? "gt" : "eq");
    } else if (command === "equivalents" && args.length === 1) {
      const stdin = await Bun.stdin.text();
      const lines = stdin.split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      for (const name of equivalents(args[0], lines)) {
        console.log(name);
      }
    } else if (command === "stable-tag" && args.length === 1) {
      const data = fs.readFileSync(args[0]);
      console.log(stableTag(data));
    } else if (command === "plugin-version" && args.length === 1) {
      console.log(pluginVersion(args[0]));
    } else {
      process.stderr.write(USAGE);
      return 2;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${message}\n`);
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
