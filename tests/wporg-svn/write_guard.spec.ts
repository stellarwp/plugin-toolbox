/**
 * The test-only write guard: no test or QA run may write to a non-file:// repository.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refusal } from "./guard/write_guard.ts";
import { GUARD_BIN, baseEnv, hasSvnTools } from "./support.ts";

const REMOTE = "https://plugins.svn.wordpress.org.invalid/fixture-plugin"; // .invalid never resolves
const LOCAL = "file:///tmp/repo/fixture-plugin";

const rootOf = (remote: boolean) => () => (remote ? REMOTE : LOCAL);

describe("wporg-svn write guard refusal rules", () => {
  const refused = (tool: string, args: string[], remoteWc = false) =>
    refusal(tool, args, rootOf(remoteWc)) !== null;

  test("svnmucc only writes to file URLs", () => {
    expect(refused("svnmucc", ["-m", "x", "mkdir", `${REMOTE}/tags/1.0`])).toBe(true);
    expect(refused("svnmucc", ["-U", REMOTE, "-m", "x", "rm", "trunk"])).toBe(true);
    expect(refused("svnmucc", ["-m", "x", "rm", "trunk"])).toBe(true);
    expect(refused("svnmucc", ["cp", "1", `${LOCAL}/a`, "svn://example.invalid/b"])).toBe(true);
    expect(refused("svnmucc", ["-m", "x", "cp", "3", `${LOCAL}/tags/1`, `${LOCAL}/tags/2`])).toBe(false);
  });

  test("svnrdump only loads into file URLs", () => {
    expect(refused("svnrdump", ["load", REMOTE])).toBe(true);
    expect(refused("svnrdump", ["--non-interactive", "--config-dir", "/tmp/c", "load", "--", REMOTE])).toBe(true);
    expect(refused("svnrdump", ["load"])).toBe(true);
    expect(refused("svnrdump", ["load", LOCAL])).toBe(false);
    expect(refused("svnrdump", ["dump", "--quiet", "-r", "5", "--", `${REMOTE}/tags/1.0`])).toBe(false);
  });

  test("svn URL writes to remote repositories are refused", () => {
    const cases = [
      ["mkdir", "-m", "x", `${REMOTE}/tags/9`],
      ["rm", "-m", "x", `${REMOTE}/trunk`],
      ["copy", "-m", "x", `${REMOTE}/trunk`, `${REMOTE}/tags/9`],
      ["import", "-m", "x", ".", `${REMOTE}/trunk`],
      ["propset", "--revprop", "-r", "5", "svn:log", "x", REMOTE],
      ["--non-interactive", "--config-dir", "/tmp/c", "move", "-m", "x", `${REMOTE}/a`, `${REMOTE}/b`],
      ["mkdir", "-m", "x", "http://plugins.svn.wordpress.org.invalid/x"],
    ];
    for (const args of cases) {
      expect(refused("svn", args)).toBe(true);
    }
  });

  test("svn working copy writes check the repository root", () => {
    const cases = [
      ["commit", "-m", "x"],
      ["ci", "-m", "x", "wc"],
      ["lock", "wc/f"],
      ["unlock", "wc/f"],
      ["--config-dir", "/tmp/c", "commit", "-m", "x", "wc"],
      ["rm", "wc/f"],
      ["propset", "p", "v", "wc/f"],
    ];
    for (const args of cases) {
      expect(refused("svn", args, true)).toBe(true);
      expect(refused("svn", args, false)).toBe(false);
    }
  });

  test("reads and local operations pass", () => {
    const cases = [
      ["cat", `${REMOTE}/trunk/readme.txt`],
      ["list", "--xml", `${REMOTE}/tags`],
      ["info", "--show-item", "revision", REMOTE],
      ["log", "-v", REMOTE],
      ["export", `${REMOTE}/tags/1.0`, "/tmp/x"],
      ["checkout", `${REMOTE}/trunk`, "/tmp/wc"],
      ["diff", "--summarize", `${REMOTE}/a`, `${REMOTE}/b`],
      ["proplist", "-R", REMOTE],
      ["add", "wc/new"],
      ["status", "--xml", "wc"],
      ["update", "wc"],
      ["--version", "--quiet"],
    ];
    for (const args of cases) {
      expect(refused("svn", args, true)).toBe(false);
    }
  });
});

describe("wporg-svn write guard shims", () => {
  let tmp: string;
  let env: Record<string, string>;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wporg-guard-"));
    env = baseEnv(tmp);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function runShim(argv: string[]) {
    return Bun.spawnSync(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  }

  test("remote writes never reach svn", () => {
    const cases = [
      ["svnmucc", "--non-interactive", "-m", "x", "mkdir", `${REMOTE}/tags/9`],
      ["svn", "--non-interactive", "mkdir", "-m", "x", `${REMOTE}/tags/9`],
      ["svnrdump", "--non-interactive", "load", REMOTE],
    ];
    for (const argv of cases) {
      const result = runShim(argv);
      const stderr = new TextDecoder().decode(result.stderr);
      expect(result.exitCode).toBe(99);
      expect(stderr).toContain("write-guard: refused");
    }
  });

  test.skipIf(!hasSvnTools() && !process.env.CI)("local writes and reads pass through", () => {
    const repo = path.join(tmp, "repo");
    const init = Bun.spawnSync(["svnadmin", "create", repo]);
    expect(init.exitCode).toBe(0);
    const url = `file://${repo}`;
    expect(runShim(["svnmucc", "-m", "x", "mkdir", `${url}/a`]).exitCode).toBe(0);
    expect(runShim(["svn", "mkdir", "-m", "x", `${url}/b`]).exitCode).toBe(0);
    const listing = runShim(["svn", "list", url]);
    expect(new TextDecoder().decode(listing.stdout).trim().split(/\s+/)).toEqual(["a/", "b/"]);
  });

  test("shims are first on the test PATH", () => {
    for (const tool of ["svn", "svnmucc", "svnrdump"]) {
      const proc = Bun.spawnSync(["sh", "-c", `command -v ${tool}`], { env, stdout: "pipe", stderr: "pipe" });
      expect(path.dirname(new TextDecoder().decode(proc.stdout).trim())).toBe(GUARD_BIN);
    }
  });
});
