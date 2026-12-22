/**
 * Shared paths, fixtures and the action runner for the wporg-svn tests.
 *
 * Every SVN write here goes to a throwaway file:// repository, and the write
 * guard (guard/bin) sits first on PATH for every subprocess, hooks included.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { iterTag, parseXml } from "../../.github/actions/wporg-svn/lib/svnxml.ts";

export const TESTS = path.dirname(path.resolve(import.meta.path));
export const REPO = path.dirname(path.dirname(TESTS));
export const ACTIONS = path.join(REPO, ".github", "actions", "wporg-svn");
export const LIB = path.join(ACTIONS, "lib");
export const GUARD_BIN = path.join(TESTS, "guard", "bin");

export const SLUG = "fixture-plugin";
export const USERNAME = "fixture-user";
// Sentinels: neither may ever appear in anything an action prints or writes.
export const PASSWORD = "sentinel-password-7c1e";
export const SIGNATURE = "sentinel-signature-93ab";

export const README_TEMPLATE = (stable: string, version: string) => `=== Fixture Plugin ===
Contributors: fixture
Requires at least: 6.0
Tested up to: 6.6
Stable tag: ${stable}
License: GPLv2

A fixture.

== Changelog ==

= ${version} =
* Release ${version}.
`;

export const PHP_TEMPLATE = (version: string) => `<?php
/**
 * Plugin Name: Fixture Plugin
 * Version: ${version}
 */
`;

export type FileContent = string | Uint8Array | Buffer | null;
export type FileTree = Record<string, FileContent>;

export interface ZipEntrySpec {
  data?: string | Uint8Array | Buffer;
  mode?: number;
  host?: number;
  compress?: "deflated" | "stored";
  flags?: number;
  extra?: Buffer;
}

export function baseEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("GITHUB_") || k.startsWith("RUNNER_") || k.startsWith("WPORG_") || k.startsWith("CURL_")) {
      continue;
    }
    env[k] = v;
  }
  env.PATH = `${GUARD_BIN}${path.delimiter}${process.env.PATH ?? ""}`;
  env.HOME = home;
  env.LC_ALL = "C.UTF-8";
  return env;
}

export function writeFileRel(root: string, rel: string, data: string | Uint8Array | Buffer): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof data === "string" ? Buffer.from(data, "utf8") : data);
  return full;
}

export function plugin(version: string, stable?: string, extra?: FileTree): FileTree {
  return {
    "readme.txt": README_TEMPLATE(stable ?? version, version),
    "fixture-plugin.php": PHP_TEMPLATE(version),
    ...(extra ?? {}),
  };
}

export const STABLE: FileTree = plugin("1.0", undefined, {
  "keep.txt": "unchanged",
  "same-size.txt": "AAAA",
  "src/a.php": "<?php // a 1.0",
  "src/old-dir/x.php": "<?php // removed in 1.1",
  ".hidden": "old dotfile",
  "old@x.txt": "removed in 1.1",
  "will-be-dir": "a file in 1.0",
  "will-be-file/child.txt": "a directory in 1.0",
  "languages/caf\u00e9.txt": "non-ASCII name, edited in 1.1",
  "languages/old-\u00fcml\u00e4ut.txt": "non-ASCII name, removed in 1.1",
});

export const NEXT: FileTree = plugin("1.1", undefined, {
  "keep.txt": "unchanged",
  "same-size.txt": "BBBB",
  "src/a.php": "<?php // a 1.1",
  "src/new.php": "<?php // hidden by svn:ignore on src",
  "src/new dir/with space.php": "<?php // spaces",
  "a@b.txt": "at sign",
  "-dash.txt": "leading dash",
  ".htaccess": "new dotfile",
  "will-be-dir/child.txt": "now a directory",
  "will-be-file": "now a file",
  "empty-dir/": null,
  "vendor/lib.so": Buffer.from("\x7fELF", "latin1"),
  "lang/new.mo": Buffer.concat(
    Array.from({ length: 64 }, () => Buffer.from([0xde, 0x12, 0x04, 0x95, 0x00, 0x00, 0x00, 0x00])),
  ),
  "build~": "matches the default global-ignores",
  "languages/caf\u00e9.txt": "non-ASCII name, edited",
  "languages/na\u00efve r\u00e9sum\u00e9.txt": "non-ASCII name, added",
  "\u65e5\u672c\u8a9e/\u30d5\u30a1\u30a4\u30eb.txt": "CJK names, added",
});

export function asBytes(files: FileTree): Record<string, Buffer | null> {
  const out: Record<string, Buffer | null> = {};
  for (const [k, v] of Object.entries(files)) {
    if (v === null) {
      out[k] = null;
    } else if (typeof v === "string") {
      out[k] = Buffer.from(v, "utf8");
    } else {
      out[k] = Buffer.from(v);
    }
  }
  return out;
}

export function buildZipBuffer(
  entries: Array<[string, FileContent | ZipEntrySpec]>,
  defaultCompress: "deflated" | "stored" = "deflated",
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const [name, value] of entries) {
    let spec: ZipEntrySpec;
    if (value !== null && typeof value === "object" && !(value instanceof Uint8Array) && !Buffer.isBuffer(value)) {
      spec = value;
    } else {
      spec = { data: value ?? Buffer.alloc(0) };
    }

    const rawData =
      spec.data === undefined
        ? Buffer.alloc(0)
        : typeof spec.data === "string"
          ? Buffer.from(spec.data, "utf8")
          : Buffer.from(spec.data);

    const compress = spec.compress ?? defaultCompress;
    const method = compress === "stored" ? 0 : 8;
    const payload = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = zlib.crc32(rawData) >>> 0;
    const nameBuf = Buffer.from(name, "utf8");
    const extraBuf = spec.extra ?? Buffer.alloc(0);

    const isAscii = nameBuf.every((b) => b < 0x80);
    const flags = spec.flags !== undefined ? spec.flags : isAscii ? 0 : 0x800;
    const host = spec.host ?? 3;
    const isDir = name.endsWith("/");
    const mode = spec.mode !== undefined ? spec.mode : isDir ? 0o040755 : 0o100644;
    const externalAttr = (mode << 16) >>> 0;
    const versionMadeBy = ((host & 0xff) << 8) | 20;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(rawData.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(extraBuf.length, 28);
    locals.push(local, nameBuf, extraBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(versionMadeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(rawData.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(extraBuf.length, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(externalAttr, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf, extraBuf);

    offset += 30 + nameBuf.length + extraBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralDir, eocd]);
}

export function makeZip(files: FileTree, wrapper?: string): Buffer {
  const entries: Array<[string, FileContent]> = Object.entries(asBytes(files)).map(([rel, data]) => [
    wrapper ? `${wrapper}/${rel}` : rel,
    data ?? Buffer.alloc(0),
  ]);
  return buildZipBuffer(entries);
}

export function patchName(zipPath: string, placeholder: string, raw: Buffer): void {
  const placeholderBuf = Buffer.from(placeholder, "utf8");
  if (placeholderBuf.length !== raw.length) {
    throw new Error("placeholder and raw must have equal byte length");
  }
  const blob = Buffer.from(fs.readFileSync(zipPath));
  let count = 0;
  let pos = 0;
  while ((pos = blob.indexOf(placeholderBuf, pos)) !== -1) {
    raw.copy(blob, pos);
    pos += raw.length;
    count++;
  }
  if (count !== 2) {
    throw new Error(`expected 2 occurrences of placeholder, found ${count}`);
  }
  fs.writeFileSync(zipPath, blob);
}

export function unicodePathExtra(headerRaw: Buffer, unicodeNames: string[], crcOverride?: number): Buffer {
  const crc = crcOverride !== undefined ? crcOverride >>> 0 : zlib.crc32(headerRaw) >>> 0;
  const parts: Buffer[] = [];
  for (const name of unicodeNames) {
    const nameBytes = Buffer.from(name, "utf8");
    const field = Buffer.alloc(5 + nameBytes.length);
    field.writeUInt8(1, 0);
    field.writeUInt32LE(crc, 1);
    nameBytes.copy(field, 5);

    const header = Buffer.alloc(4);
    header.writeUInt16LE(0x7075, 0);
    header.writeUInt16LE(field.length, 2);
    parts.push(header, field);
  }
  return Buffer.concat(parts);
}

export function makeZipWithUnicodeEntry(
  baseFiles: FileTree,
  headerRaw: Buffer,
  unicodeNames: string[],
  options: { data?: Buffer; crc?: number } = {},
): Buffer {
  const placeholder = "q".repeat(headerRaw.length);
  const extra = unicodePathExtra(headerRaw, unicodeNames, options.crc);
  const entries: Array<[string, FileContent | ZipEntrySpec]> = [
    ...Object.entries(baseFiles),
    [placeholder, { data: options.data ?? Buffer.from("z"), flags: 0, extra }],
  ];
  const buf = buildZipBuffer(entries);
  const placeholderBuf = Buffer.from(placeholder, "utf8");
  let pos = 0;
  let count = 0;
  while ((pos = buf.indexOf(placeholderBuf, pos)) !== -1) {
    headerRaw.copy(buf, pos);
    pos += headerRaw.length;
    count++;
  }
  if (count !== 2) {
    throw new Error(`expected 2 placeholder occurrences, got ${count}`);
  }
  return buf;
}

export function readTree(root: string): Record<string, Buffer | null> {
  const tree: Record<string, Buffer | null> = {};

  function walk(dir: string, relDir: string): void {
    for (const name of fs.readdirSync(dir)) {
      if (relDir === "" && name === ".svn") continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        tree[`${rel}/`] = null;
        walk(full, rel);
      } else {
        tree[rel] = fs.readFileSync(full);
      }
    }
  }

  walk(root, "");
  return tree;
}

export function expectedTree(files: FileTree): Record<string, Buffer | null> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wporg-expected-"));
  try {
    for (const [rel, data] of Object.entries(asBytes(files))) {
      if (rel.endsWith("/")) {
        fs.mkdirSync(path.join(root, rel), { recursive: true });
      } else {
        writeFileRel(root, rel, data ?? Buffer.alloc(0));
      }
    }
    return readTree(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function treesEqual(a: Record<string, Buffer | null>, b: Record<string, Buffer | null>): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (k !== keysB[i]) return false;
    const va = a[k];
    const vb = b[k];
    if (va === null && vb === null) continue;
    if (va === null || vb === null) return false;
    if (!va.equals(vb)) return false;
  }
  return true;
}

export function hasSvnTools(): boolean {
  return Boolean(Bun.which("svn") && Bun.which("svnadmin") && Bun.which("svnmucc"));
}

export class Repo {
  env: Record<string, string>;
  dir: string;
  staging: string;
  root: string;
  base: string;
  private tempCounter = 0;

  constructor(workdir: string, env: Record<string, string>, slug = SLUG, create = true) {
    this.env = env;
    this.dir = path.join(workdir, "repo");
    this.staging = path.join(workdir, "staging");
    this.root = pathToFileURL(this.dir).href;
    this.base = `${this.root}/${slug}`;
    if (create) {
      fs.mkdirSync(this.staging, { recursive: true });
      const init = Bun.spawnSync(["svnadmin", "create", this.dir], { env, stdout: "pipe", stderr: "pipe" });
      if (init.exitCode !== 0) {
        throw new Error(new TextDecoder().decode(init.stderr));
      }
      this.mucc(
        ["mkdir", this.base, "mkdir", this.url("trunk"), "mkdir", this.url("tags"), "mkdir", this.url("assets")],
      );
    }
  }

  url(sub = ""): string {
    return sub ? `${this.base}/${sub}` : this.base;
  }

  svn(args: string[], check = true): Buffer {
    const proc = Bun.spawnSync(["svn", "--non-interactive", ...args], {
      env: this.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (check && proc.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(proc.stderr));
    }
    return Buffer.from(proc.stdout);
  }

  mucc(actions: string[], message = "fixture"): number {
    const proc = Bun.spawnSync(["svnmucc", "--non-interactive", "-m", message, ...actions], {
      env: this.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(proc.stderr));
    }
    const out = new TextDecoder().decode(proc.stdout);
    const match = /^r(\d+) committed/.exec(out);
    if (!match) throw new Error(`unexpected svnmucc output: ${out}`);
    return Number.parseInt(match[1], 10);
  }

  head(): number {
    return Number.parseInt(this.svn(["info", "--show-item", "revision", this.root]).toString("utf8").trim(), 10);
  }

  putTree(subPath: string, files: FileTree, message = "fixture"): number {
    const actions: string[] = ["mkdir", this.url(subPath)];
    const created = new Set<string>([this.url(subPath)]);
    const dirs = new Set<string>();
    for (const rel of Object.keys(files)) {
      const clean = rel.endsWith("/") ? rel.slice(0, -1) : path.dirname(rel);
      if (clean && clean !== ".") dirs.add(clean);
    }
    const sortedDirs = [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    for (const rel of sortedDirs) {
      const parts = rel.split("/");
      for (let depth = 1; depth <= parts.length; depth++) {
        const sub = parts.slice(0, depth).join("/");
        const target = this.url(`${subPath}/${sub}`);
        if (!created.has(target)) {
          created.add(target);
          actions.push("mkdir", target);
        }
      }
    }
    for (const [rel, data] of Object.entries(asBytes(files)).sort(([a], [b]) => a.localeCompare(b))) {
      if (rel.endsWith("/")) continue;
      const local = path.join(this.staging, `stage-${++this.tempCounter}`);
      fs.writeFileSync(local, data ?? Buffer.alloc(0));
      actions.push("put", local, this.url(`${subPath}/${rel}`));
    }
    return this.mucc(actions, message);
  }

  seed(stable = "1.0", files?: FileTree): number {
    this.putTree("trunk-new", files ?? plugin(stable));
    this.mucc(["rm", this.url("trunk"), "mv", this.url("trunk-new"), this.url("trunk")]);
    const banner = writeFileRel(this.staging, "banner.png", Buffer.from("\x89PNG banner", "latin1"));
    this.mucc(["put", banner, this.url("assets/banner.png")]);
    return this.mucc(["cp", "HEAD", this.url("trunk"), this.url(`tags/${stable}`)]);
  }

  tree(subPath: string, rev: string | number = "HEAD"): Record<string, Buffer | null> {
    const dest = path.join(this.staging, `export-${++this.tempCounter}`);
    this.svn(["export", "-q", "--ignore-externals", "-r", String(rev), `${this.url(subPath)}@${rev}`, dest]);
    try {
      return readTree(dest);
    } finally {
      fs.rmSync(dest, { recursive: true, force: true });
    }
  }

  cat(subPath: string, rev: string | number = "HEAD"): Buffer {
    return this.svn(["cat", "-r", String(rev), `${this.url(subPath)}@${rev}`]);
  }

  lastChanged(subPath: string, rev: string | number = "HEAD"): number {
    return Number.parseInt(
      this.svn(["info", "--show-item", "last-changed-revision", `${this.url(subPath)}@${rev}`])
        .toString("utf8")
        .trim(),
      10,
    );
  }

  exists(subPath: string, rev: string | number = "HEAD"): boolean {
    return this.svn(["info", `${this.url(subPath)}@${rev}`], false).length > 0;
  }

  props(subPath: string, rev: string | number = "HEAD"): Record<string, Record<string, string>> {
    const target = this.url(subPath);
    const xml = this.svn(["proplist", "-R", "-v", "--xml", "-r", String(rev), `${target}@${rev}`]).toString("utf8");
    const doc = parseXml(xml);
    const found: Record<string, Record<string, string>> = {};
    for (const node of iterTag(doc, "target")) {
      const nodePath = node.attrs.path ?? "";
      const rel = nodePath.slice(target.length).replace(/^\/+/, "");
      const map: Record<string, string> = {};
      for (const prop of iterTag(node, "property")) {
        if (prop.attrs.name) map[prop.attrs.name] = prop.text;
      }
      found[rel] = map;
    }
    return found;
  }

  changed(rev: number): Array<[string, string]> {
    const xml = this.svn(["log", "-v", "--xml", "-r", String(rev), this.root]).toString("utf8");
    const doc = parseXml(xml);
    const pairs: Array<[string, string]> = [];
    for (const p of iterTag(doc, "path")) {
      pairs.push([p.attrs.action ?? "", p.text]);
    }
    return pairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  }

  hook(name: string, body: string): void {
    const exports = ["PATH", "HOME", "LC_ALL"].map((k) => `export ${k}='${this.env[k]}'\n`).join("");
    const hookPath = path.join(this.dir, "hooks", name);
    fs.writeFileSync(hookPath, `#!/bin/sh\n${exports}${body}`);
    fs.chmodSync(hookPath, 0o755);
  }
}

let cachedCert: { cert: string; key: string; dir: string } | null = null;

export function certificate(): { cert: string; key: string } {
  if (!cachedCert) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wporg-cert-"));
    const cert = path.join(dir, "cert.pem");
    const key = path.join(dir, "key.pem");
    const proc = Bun.spawnSync(
      [
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", key, "-out", cert, "-days", "2",
        "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      throw new Error(`openssl failed: ${new TextDecoder().decode(proc.stderr)}`);
    }
    cachedCert = { cert, key, dir };
    process.on("exit", () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });
  }
  return { cert: cachedCert.cert, key: cachedCert.key };
}

export type RouteHandler = Buffer | ((req: Request) => Response | Promise<Response>);

export class HttpsServer {
  routes: Record<string, RouteHandler> = {};
  requests: Array<{ path: string; headers: Record<string, string> }> = [];
  url: string;
  ca: string;
  private server: ReturnType<typeof Bun.serve>;

  constructor() {
    const { cert, key } = certificate();
    this.ca = cert;
    const owner = this;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: {
        cert: Bun.file(cert),
        key: Bun.file(key),
      },
      fetch(req) {
        const parsed = new URL(req.url);
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k] = v;
        });
        owner.requests.push({ path: `${parsed.pathname}${parsed.search}`, headers });
        const route = owner.routes[parsed.pathname];
        if (route === undefined) {
          return new Response("Not Found", { status: 404 });
        }
        if (typeof route === "function") {
          return route(req);
        }
        return new Response(route, {
          status: 200,
          headers: { "Content-Length": String(route.length) },
        });
      },
    });
    this.url = `https://127.0.0.1:${this.server.port}`;
  }

  close(): void {
    this.server.stop(true);
  }
}

export interface ActionResult {
  code: number;
  stdout: string;
  stderr: string;
  log: string;
  outputs: Record<string, string>;
  summary: string;
}

export class ActionHarness {
  tmp: string;
  home: string;
  scratch: string;
  env: Record<string, string>;
  repo: Repo;
  private _https: HttpsServer | null = null;

  constructor(slug = SLUG) {
    this.tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wporg-action-")));
    this.home = path.join(this.tmp, "home");
    this.scratch = path.join(this.tmp, "scratch");
    fs.mkdirSync(this.home);
    fs.mkdirSync(this.scratch);
    this.env = baseEnv(this.home);
    this.repo = new Repo(this.tmp, this.env, slug);
  }

  get https(): HttpsServer {
    if (!this._https) {
      this._https = new HttpsServer();
    }
    return this._https;
  }

  cleanup(): void {
    this._https?.close();
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  actionEnv(overrides: Record<string, string | null | undefined> = {}): Record<string, string> {
    const merged: Record<string, string | null | undefined> = {
      ...this.env,
      WPORG_SVN_TEST_ROOT: this.repo.root,
      WPORG_SLUG: SLUG,
      WPORG_USERNAME: USERNAME,
      WPORG_PASSWORD: PASSWORD,
      TMPDIR: this.scratch,
      GITHUB_OUTPUT: path.join(this.tmp, "github-output"),
      GITHUB_STEP_SUMMARY: path.join(this.tmp, "github-summary"),
      WRITE_GUARD_LOG: path.join(this.tmp, "svn-calls.jsonl"),
    };
    if (this._https) {
      merged.CURL_CA_BUNDLE = this._https.ca;
    }
    Object.assign(merged, overrides);
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(merged)) {
      if (v !== null && v !== undefined) clean[k] = v;
    }
    return clean;
  }

  wrap(tool: string, body: string): void {
    const folder = path.join(this.tmp, "wrappers");
    fs.mkdirSync(folder, { recursive: true });
    const wrapperPath = path.join(folder, tool);
    const next =
      tool === "svn" || tool === "svnmucc" || tool === "svnrdump"
        ? path.join(GUARD_BIN, tool)
        : (Bun.which(tool) ?? tool);
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nNEXT='${next}'\n${body}\n`);
    fs.chmodSync(wrapperPath, 0o755);
    const prefix = `${folder}${path.delimiter}`;
    this.env.PATH = prefix + this.env.PATH.replace(prefix, "");
  }

  start(action: string, overrides: Record<string, string | null | undefined> = {}) {
    fs.writeFileSync(path.join(this.tmp, "github-output"), "");
    fs.writeFileSync(path.join(this.tmp, "github-summary"), "");
    const script = path.join(ACTIONS, action, `${action}.sh`);
    return Bun.spawn(["bash", script], {
      env: this.actionEnv(overrides),
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  async finish(proc: ReturnType<typeof Bun.spawn>): Promise<ActionResult> {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    const outputsText = fs.readFileSync(path.join(this.tmp, "github-output"), "utf8");
    const outputs: Record<string, string> = {};
    for (const line of outputsText.split("\n")) {
      const eq = line.indexOf("=");
      if (eq !== -1) outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
    const summary = fs.readFileSync(path.join(this.tmp, "github-summary"), "utf8");
    const result: ActionResult = { code, stdout, stderr, log: stdout + stderr, outputs, summary };

    // Invariants for every run, successful or not.
    const leftover = fs.readdirSync(this.scratch);
    if (leftover.length > 0) {
      throw new Error(`the action left temporary files behind: ${leftover.join(", ")}`);
    }
    const everything = result.log + summary + JSON.stringify(outputs);
    for (const secret of [PASSWORD, SIGNATURE]) {
      if (everything.includes(secret)) {
        throw new Error("a secret leaked into the action's output");
      }
    }
    if (/^::(?!error|warning|notice|add-mask)/m.test(everything)) {
      throw new Error("unexpected workflow command");
    }
    return result;
  }

  async runAction(action: string, overrides: Record<string, string | null | undefined> = {}): Promise<ActionResult> {
    return this.finish(this.start(action, overrides));
  }

  svnCalls(): string[][] {
    const logPath = path.join(this.tmp, "svn-calls.jsonl");
    if (!fs.existsSync(logPath)) return [];
    return fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  }
}
