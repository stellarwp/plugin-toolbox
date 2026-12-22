#!/usr/bin/env bun
/**
 * Refuse SVN writes to anything but file:// repositories.
 *
 * Test-only. The bin/ shims put this in front of the real svn, svnmucc and
 * svnrdump, so no test, fixture or QA run can write to a production repository,
 * even by mistake.
 * Reads pass straight through. The rule is deliberately conservative: anything
 * that looks like a write is checked, and a false refusal only fails loudly.
 *
 * Usage: write_guard.ts svn|svnmucc|svnrdump ARGS...
 * With WRITE_GUARD_LOG set, every argv is appended to that file as a JSON line.
 */

import fs from "node:fs";
import path from "node:path";

export const BIN = path.join(path.dirname(path.resolve(import.meta.path)), "bin");
const URL_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;

// svn subcommands that commit, or that commit when given a URL.
const SVN_WRITES = new Set([
  "commit", "ci", "import", "mkdir", "copy", "cp", "move", "mv", "rename", "ren", "delete", "del",
  "remove", "rm", "propset", "pset", "ps", "propdel", "pdel", "pd", "propedit", "pedit", "pe",
  "lock", "unlock",
]);

export function isRemote(value: string): boolean {
  const match = URL_RE.exec(value);
  return Boolean(match && match[1].toLowerCase() !== "file");
}

export function realTool(tool: string): string {
  const guard = fs.realpathSync(BIN);
  let dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const resolved = dirs.map((d) => {
    try {
      return fs.realpathSync(d);
    } catch {
      return d;
    }
  });
  const guardIdx = resolved.indexOf(guard);
  if (guardIdx !== -1) {
    dirs = dirs.slice(guardIdx + 1);
  }
  for (const dir of dirs) {
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (realDir === guard) continue;
    const candidate = path.join(dir, tool);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  process.stderr.write(`write-guard: no real ${tool} on PATH\n`);
  process.exit(1);
}

export function repoRoot(targetPath: string): string | null {
  const proc = Bun.spawnSync(
    [realTool("svn"), "info", "--non-interactive", "--show-item", "repos-root-url", "--", `${targetPath}@`],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) return null;
  return new TextDecoder().decode(proc.stdout).trim();
}

export function refusal(
  tool: string,
  args: string[],
  rootOf: (p: string) => string | null = repoRoot,
): string | null {
  if (tool === "svnmucc") {
    const urls = args.filter((arg) => URL_RE.test(arg));
    if (urls.length === 0) {
      return "svnmucc without an explicit file:// URL";
    }
    if (urls.some(isRemote)) {
      return "svnmucc to a non-file:// repository";
    }
    return null;
  }

  if (tool === "svnrdump") {
    if (!args.includes("load")) {
      return null;
    }
    const urls = args.filter((arg) => URL_RE.test(arg));
    if (urls.length === 0 || urls.some(isRemote)) {
      return "svnrdump load into anything but a file:// repository";
    }
    return null;
  }

  if (!args.some((arg) => SVN_WRITES.has(arg)) && !args.includes("--revprop")) {
    return null;
  }
  if (args.some(isRemote)) {
    return "svn write to a non-file:// repository";
  }

  const paths = args.filter((arg) => {
    if (arg.startsWith("-")) return false;
    const stripped = arg.includes("@") ? arg.slice(0, arg.lastIndexOf("@")) : arg;
    return fs.existsSync(stripped);
  });

  for (const p of [...paths, "."]) {
    const root = rootOf(p);
    if (root && isRemote(root)) {
      return "svn write from a working copy of a non-file:// repository";
    }
  }
  return null;
}

if (import.meta.main) {
  const [tool, ...args] = process.argv.slice(2);
  if (process.env.WRITE_GUARD_LOG) {
    fs.appendFileSync(process.env.WRITE_GUARD_LOG, `${JSON.stringify([tool, ...args])}\n`);
  }
  const reason = refusal(tool, args);
  if (reason) {
    process.stderr.write(`write-guard: refused: ${reason}\n`);
    process.exit(99);
  }
  const proc = Bun.spawnSync([realTool(tool), ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exit(proc.exitCode);
}
