import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TreeError, compare, sync, topPaths } from "../../.github/actions/wporg-svn/lib/tree.ts";
import { writeFileRel } from "./support.ts";

const TREE_SCRIPT = path.resolve(import.meta.dir, "..", "..", ".github", "actions", "wporg-svn", "lib", "tree.ts");

describe("wporg-svn tree", () => {
  let tmp: string;
  let src: string;
  let wc: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wporg-tree-"));
    src = path.join(tmp, "src");
    wc = path.join(tmp, "wc");
    fs.mkdirSync(src);
    fs.mkdirSync(wc);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("sync mirrors files, dirs, swaps file/dir, and leaves top-level .svn untouched", () => {
    writeFileRel(wc, ".svn/entries", "keep-meta");
    writeFileRel(wc, "keep.txt", "same");
    writeFileRel(wc, "old.txt", "remove");
    writeFileRel(wc, "swap-to-dir", "was-file");
    writeFileRel(wc, "swap-to-file/child.txt", "was-dir");

    writeFileRel(src, "keep.txt", "same");
    writeFileRel(src, "new.txt", "added");
    writeFileRel(src, "swap-to-dir/nested.txt", "now-dir");
    writeFileRel(src, "swap-to-file", "now-file");
    fs.mkdirSync(path.join(src, "empty-dir"));

    sync(src, wc);

    expect(compare(src, wc)).toEqual([]);
    expect(fs.readFileSync(path.join(wc, ".svn/entries"), "utf8")).toBe("keep-meta");
    expect(fs.existsSync(path.join(wc, "old.txt"))).toBe(false);
    expect(fs.statSync(path.join(wc, "empty-dir")).isDirectory()).toBe(true);
  });

  test("sync rejects symlinks in artifact", () => {
    fs.symlinkSync("/etc/hosts", path.join(src, "link"));
    expect(() => sync(src, wc)).toThrow(TreeError);
  });

  test("compare detects missing files, kind mismatches, and content diffs", () => {
    writeFileRel(src, "a.txt", "1111");
    writeFileRel(wc, "a.txt", "2222");
    writeFileRel(src, "only-src.txt", "x");
    expect(compare(src, wc)).toEqual(["only-src.txt", "a.txt"]);
  });

  test("topPaths removes descendants of already-selected directories", () => {
    expect(topPaths(["/wc/a/b/c.txt", "/wc/a", "/wc/a/b", "/wc/d/e.txt"])).toEqual(["/wc/a", "/wc/d/e.txt"]);
  });

  test("reconcile aborts before scheduling changes when svn status --xml returns invalid UTF-8", () => {
    const binDir = path.join(tmp, "bin");
    const callsPath = path.join(tmp, "svn-calls.log");
    fs.mkdirSync(binDir);
    const fakeSvn = path.join(binDir, "svn");
    fs.writeFileSync(
      fakeSvn,
      `#!/bin/sh
printf '%s\\n' "$*" >> "${callsPath}"
printf '<status><!-- \\377 --><target path="wc"/></status>'
`,
    );
    fs.chmodSync(fakeSvn, 0o755);
    const proc = Bun.spawnSync(["bun", "--no-env-file", "--config=/dev/null", TREE_SCRIPT, "reconcile", wc, tmp], {
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(1);
    const calls = fs.readFileSync(callsPath, "utf8").trim().split("\n");
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain("status --xml");
  });
});
