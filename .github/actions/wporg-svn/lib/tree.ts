#!/usr/bin/env bun
/**
 * Make a working copy match an artifact tree exactly, and compare trees.
 *
 * Usage:
 *   tree.ts sync SRC WC              make WC's files match SRC; WC/.svn is untouched
 *   tree.ts reconcile WC CONFIG_DIR  schedule the SVN adds, deletes and replacements
 *                                    that make WC commit as it now is; print the
 *                                    number of changed paths
 *   tree.ts compare A B              exit 0 when A and B hold the same paths, kinds
 *                                    and bytes (a top-level .svn is ignored)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findChild, iterTag, parseXml } from "./svnxml.ts";

const FIXABLE = new Set(["unversioned", "ignored", "missing", "obstructed", "modified"]);
const COMMITTABLE = new Set(["added", "deleted", "replaced", "modified"]);
// Not "copied": tag reconciles a fresh copy, where every changed node is copied.
const FLAGS = ["tree-conflicted", "switched", "wc-locked"] as const;

export class TreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TreeError";
  }
}

type EntryKind = "dir" | "file" | "other";

function kindOf(p: string): EntryKind | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
  if (st.isDirectory()) return "dir";
  return st.isFile() ? "file" : "other";
}

function lexists(p: string): boolean {
  return kindOf(p) !== null;
}

export function entries(root: string): Map<string, EntryKind> {
  const found = new Map<string, EntryKind>();

  function walk(dir: string, relDir: string): void {
    for (const name of fs.readdirSync(dir)) {
      if (relDir === "" && name === ".svn") continue;
      const rel = relDir ? path.join(relDir, name) : name;
      const full = path.join(root, rel);
      const kind = kindOf(full);
      if (kind !== null) {
        found.set(rel, kind);
        if (kind === "dir") {
          walk(full, rel);
        }
      }
    }
  }

  walk(root, "");
  return found;
}

function depth(rel: string): number {
  return rel.split(path.sep).length - 1;
}

function sortByDepth(items: Iterable<string>): string[] {
  return [...items].sort((a, b) => {
    const d = depth(a) - depth(b);
    if (d !== 0) return d;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function sameBytes(a: string, b: string): boolean {
  const statA = fs.statSync(a);
  const statB = fs.statSync(b);
  if (statA.size !== statB.size) return false;
  if (statA.size === 0) return true;

  const chunkSize = 1024 * 1024;
  const bufA = Buffer.allocUnsafe(Math.min(chunkSize, statA.size));
  const bufB = Buffer.allocUnsafe(Math.min(chunkSize, statB.size));
  const fdA = fs.openSync(a, "r");
  const fdB = fs.openSync(b, "r");
  try {
    let offset = 0;
    while (offset < statA.size) {
      const readA = fs.readSync(fdA, bufA, 0, bufA.length, offset);
      const readB = fs.readSync(fdB, bufB, 0, bufB.length, offset);
      if (readA !== readB) return false;
      if (!bufA.subarray(0, readA).equals(bufB.subarray(0, readB))) return false;
      if (readA === 0) break;
      offset += readA;
    }
    return true;
  } finally {
    fs.closeSync(fdA);
    fs.closeSync(fdB);
  }
}

function removeEntry(p: string): void {
  if (kindOf(p) === "dir") {
    fs.rmSync(p, { recursive: true, force: true });
  } else {
    fs.unlinkSync(p);
  }
}

export function sync(src: string, wc: string): void {
  const want = entries(src);
  const have = entries(wc);
  for (const kind of want.values()) {
    if (kind === "other") {
      throw new TreeError("the artifact contains something other than files and directories");
    }
  }

  for (const rel of sortByDepth(have.keys())) {
    const target = path.join(wc, rel);
    if (want.get(rel) !== have.get(rel) && lexists(target)) {
      removeEntry(target);
    }
  }

  for (const rel of sortByDepth(want.keys())) {
    const source = path.join(src, rel);
    const target = path.join(wc, rel);
    if (want.get(rel) === "dir") {
      fs.mkdirSync(target, { recursive: true });
    } else if (!lexists(target) || !sameBytes(source, target)) {
      if (lexists(target)) {
        fs.unlinkSync(target);
      }
      fs.copyFileSync(source, target);
    }
  }
}

interface StatusEntry {
  path: string;
  item: string;
  props: string;
  flags: string[];
}

class Svn {
  private base: string[];

  constructor(config: string) {
    this.base = ["svn", "--non-interactive", "--config-dir", config];
  }

  run(...args: string[]): string {
    const proc = Bun.spawnSync([...this.base, ...args], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      const errText = new TextDecoder("utf-8", { fatal: false }).decode(proc.stderr).trim();
      throw new TreeError(`svn ${args[0]} failed: ${errText.slice(-300)}`);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(proc.stdout);
  }

  status(wc: string): StatusEntry[] {
    const doc = parseXml(this.run("status", "--xml", "--no-ignore", "--", `${wc}@`));
    const found: StatusEntry[] = [];
    for (const entry of iterTag(doc, "entry")) {
      const status = findChild(entry, "wc-status");
      if (!status) continue;
      const entryPath = entry.attrs.path ?? "";
      const item = status.attrs.item ?? "";
      if (entryPath === wc && item === "added" && status.attrs.copied === "true") {
        continue;
      }
      const flags = FLAGS.filter((flag) => status.attrs[flag] === "true");
      found.push({
        path: entryPath,
        item,
        props: status.attrs.props ?? "none",
        flags,
      });
    }
    return found;
  }

  private each(args: string[], paths: string[]): void {
    if (paths.length === 0) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wporg-targets-"));
    const targetsFile = path.join(dir, "list.targets");
    try {
      fs.writeFileSync(targetsFile, paths.map((p) => `${p}@\n`).join(""), "utf8");
      this.run(...args, "--targets", targetsFile);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  add(...paths: string[]): void {
    this.each(["add", "--depth", "infinity", "--no-ignore", "--no-auto-props"], paths);
  }

  rm(...paths: string[]): void {
    this.each(["rm", "--force"], paths);
  }
}

function checkStatus(found: StatusEntry[], allowed: Set<string>, when: string): void {
  const bad = new Set<string>();
  for (const { item, props, flags } of found) {
    if (!allowed.has(item) || props === "conflicted" || flags.length > 0) {
      const suffix = flags.length > 0 ? `, ${[...flags].sort().join(", ")}` : "";
      bad.add(`${item} (props ${props}${suffix})`);
    }
  }
  if (bad.size > 0) {
    throw new TreeError(`unexpected working copy state ${when}: ${[...bad].sort().join("; ")}`);
  }
}

export function topPaths(paths: Iterable<string>): string[] {
  const tops = new Set<string>();
  for (const p of sortByDepth(paths)) {
    let parent = path.dirname(p);
    while (!tops.has(parent) && parent !== path.dirname(parent)) {
      parent = path.dirname(parent);
    }
    if (!tops.has(parent)) {
      tops.add(p);
    }
  }
  return [...tops].sort();
}

export function reconcile(wc: string, config: string): number {
  const svn = new Svn(config);
  checkStatus(svn.status(wc), FIXABLE, "before reconciling");

  // A file became a directory or the reverse: delete the old node, add the new.
  for (const { path: entryPath, item } of svn.status(wc)) {
    if (item === "obstructed") {
      const aside = fs.mkdtempSync(path.join(path.dirname(wc), "aside-"));
      const moved = path.join(aside, "item");
      fs.renameSync(entryPath, moved);
      svn.rm(entryPath);
      fs.renameSync(moved, entryPath);
      fs.rmdirSync(aside);
      svn.add(entryPath);
    }
  }

  const missing = svn.status(wc).filter((s) => s.item === "missing").map((s) => s.path);
  svn.rm(...topPaths(missing));

  const added = svn
    .status(wc)
    .filter((s) => s.item === "unversioned" || s.item === "ignored")
    .map((s) => s.path);
  svn.add(...topPaths(added));

  const final = svn.status(wc);
  checkStatus(final, COMMITTABLE, "after reconciling");
  return final.length;
}

export function compare(a: string, b: string): string[] {
  const left = entries(a);
  const right = entries(b);
  const allKeys = [...new Set([...left.keys(), ...right.keys()])].sort();
  const differ: string[] = [];

  for (const rel of allKeys) {
    if (left.get(rel) !== right.get(rel)) {
      differ.push(rel);
    }
  }
  for (const rel of allKeys) {
    if (left.get(rel) === "file" && right.get(rel) === "file") {
      if (!sameBytes(path.join(a, rel), path.join(b, rel))) {
        differ.push(rel);
      }
    }
  }
  return differ;
}

const USAGE = `Usage:
  tree.ts sync SRC WC              make WC's files match SRC; WC/.svn is untouched
  tree.ts reconcile WC CONFIG_DIR  schedule the SVN adds, deletes and replacements
                                   that make WC commit as it now is; print the
                                   number of changed paths
  tree.ts compare A B              exit 0 when A and B hold the same paths, kinds
                                   and bytes (a top-level .svn is ignored)
`;

function main(argv: string[]): number {
  const [command = "", ...args] = argv;
  try {
    if (command === "sync" && args.length === 2) {
      sync(args[0], args[1]);
    } else if (command === "reconcile" && args.length === 2) {
      console.log(reconcile(args[0], args[1]));
    } else if (command === "compare" && args.length === 2) {
      const differ = compare(args[0], args[1]);
      if (differ.length > 0) {
        process.stderr.write(`error: ${differ.length} path(s) differ, for example:\n`);
        for (const rel of differ.slice(0, 10)) {
          process.stderr.write(`  differs: ${rel}\n`);
        }
        return 1;
      }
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
  process.exit(main(process.argv.slice(2)));
}
