#!/usr/bin/env bun
/**
 * Batch runner for Codeception suites on a single booted slic stack.
 *
 * Isolation guarantees:
 * - Exports one clean WordPress DB snapshot before suite #1 and resets + re-imports before each
 *   subsequent suite.
 * - Snapshots and restores `wp-content/mu-plugins` between suites using `lstat`, refusing symlinks
 *   so nothing can traverse outside `mu-plugins`.
 * - Moves each suite's `_output/report.xml` to `$RUNNER_TEMP/slic-batch/<suite>/report.xml` and
 *   unlinks the workspace copy so Blacksmith JUnit parsers count each test exactly 1x.
 * - Writes a per-suite summary table (`Suite`, `Status`, `Duration`, `Exit code`) to
 *   `$GITHUB_STEP_SUMMARY` and stages per-suite failure logs and `_output` in `$RUNNER_TEMP`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SNAPSHOT_FILENAME = "ci-slic-batch-snapshot.sql";
const SNAPSHOT_CONTAINER_PATH = `/var/www/html/wp-content/${SNAPSHOT_FILENAME}`;
const SUITE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

export interface SuiteResult {
  suite: string;
  status: "PASS" | "FAIL" | "SKIPPED";
  durationMs: number;
  exitCode: number | null;
}

export interface RunBatchResult {
  exitCode: number;
  results: SuiteResult[];
  failedSuites: string[];
  junitDir: string;
  failureDir: string;
  artifactName: string;
}

export function parseSuites(raw: string): string[] {
  const suites = raw
    .split(/[,\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (suites.length === 0) {
    throw new Error("No suites specified. Pass a comma- or newline-separated list in `suites`.");
  }

  for (const suite of suites) {
    if (!SUITE_NAME_RE.test(suite) || suite === "." || suite === "..") {
      throw new Error(`Invalid suite name '${suite}': only letters, digits, '.', '_' and '-' are allowed.`);
    }
  }
  return suites;
}

export function splitArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote) {
    throw new Error("Unterminated quote in suite-args.");
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

function assertNotSymlink(targetPath: string, label: string): fs.Stats {
  const st = fs.lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symlinked ${label}: ${targetPath}`);
  }
  return st;
}

/**
 * Recursively copies regular files and directories from `src` to `dst`, refusing symlinks or
 * special files so nothing can traverse outside the directory.
 */
export function copyTreeSafe(src: string, dst: string, label: string): void {
  const srcStat = assertNotSymlink(src, label);
  if (!srcStat.isDirectory()) {
    throw new Error(`Expected ${label} to be a directory: ${src}`);
  }
  fs.mkdirSync(dst, { recursive: true });
  assertNotSymlink(dst, `${label} destination`);

  for (const entry of fs.readdirSync(src)) {
    const srcEntry = path.join(src, entry);
    const dstEntry = path.join(dst, entry);
    const st = assertNotSymlink(srcEntry, `${label} entry`);

    if (st.isDirectory()) {
      copyTreeSafe(srcEntry, dstEntry, label);
    } else if (st.isFile()) {
      fs.copyFileSync(srcEntry, dstEntry);
    } else {
      throw new Error(`Unsupported file type in ${label}: ${entry}`);
    }
  }
}

/**
 * Clears all entries inside `dir` without following symlinks (symlinks created by a suite are
 * unlinked directly rather than followed).
 */
export function clearDirSafe(dir: string, label: string): void {
  const st = assertNotSymlink(dir, label);
  if (!st.isDirectory()) {
    throw new Error(`Expected ${label} to be a directory: ${dir}`);
  }
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const entryStat = fs.lstatSync(full);
    if (entryStat.isDirectory() && !entryStat.isSymbolicLink()) {
      clearDirSafe(full, label);
      fs.rmdirSync(full);
    } else {
      fs.unlinkSync(full);
    }
  }
}

/**
 * Moves `<outputDir>/report.xml` into `<junitRoot>/<suite>/report.xml` and removes the workspace
 * copy so Blacksmith JUnit reporting counts every test exactly 1x.
 */
export function stageJunitReport(outputDir: string, junitRoot: string, suite: string): boolean {
  if (!fs.existsSync(outputDir)) return false;
  const outStat = fs.lstatSync(outputDir);
  if (outStat.isSymbolicLink() || !outStat.isDirectory()) return false;

  const reportSrc = path.join(outputDir, "report.xml");
  let reportStat: fs.Stats;
  try {
    reportStat = fs.lstatSync(reportSrc);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }

  if (reportStat.isSymbolicLink() || !reportStat.isFile()) {
    throw new Error(`Refusing to stage non-regular report.xml: ${reportSrc}`);
  }

  const destDir = path.join(junitRoot, suite);
  fs.mkdirSync(destDir, { recursive: true });
  const destFile = path.join(destDir, "report.xml");
  fs.copyFileSync(reportSrc, destFile);
  fs.unlinkSync(reportSrc);
  return true;
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

export function formatSummaryMarkdown(target: string, phpVersion: string, results: SuiteResult[]): string {
  const lines = [
    `### Codeception suites (${target}${phpVersion ? `, PHP ${phpVersion}` : ""})`,
    "",
    "| Suite | Status | Duration | Exit code |",
    "| --- | --- | ---: | ---: |",
  ];

  for (const r of results) {
    const code = r.exitCode === null ? "-" : String(r.exitCode);
    const dur = r.status === "SKIPPED" ? "-" : formatDuration(r.durationMs);
    lines.push(`| \`${r.suite}\` | ${r.status} | ${dur} | ${code} |`);
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}

function runCommand(
  cmd: string[],
  env: Record<string, string | undefined>,
  streamLog?: (s: string) => void,
): { exitCode: number; output: string } {
  const proc = Bun.spawnSync(cmd, {
    env: env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(proc.stdout);
  const stderr = new TextDecoder().decode(proc.stderr);
  const combined = stdout + stderr;
  if (streamLog) {
    if (stdout) streamLog(stdout);
    if (stderr) streamLog(stderr);
  }
  return { exitCode: proc.exitCode, output: combined };
}

function selectTargetAndResolvePath(
  slicBin: string,
  target: string,
  env: Record<string, string | undefined>,
  writeLog: (s: string) => void,
): string | null {
  const usingRes = runCommand([slicBin, "using"], env);
  if (usingRes.exitCode !== 0) {
    throw new Error(`slic using failed (exit ${usingRes.exitCode}): ${usingRes.output.trim()}`);
  }
  const cleanUsing = usingRes.output.replace(ANSI_RE, "");
  const currentMatch = /^Using (.+)$/m.exec(cleanUsing);
  let targetOutput = cleanUsing;

  if (!currentMatch || currentMatch[1].trim() !== target) {
    const useRes = runCommand([slicBin, "use", target], env, writeLog);
    if (useRes.exitCode !== 0) {
      throw new Error(`slic use ${target} failed (exit ${useRes.exitCode})`);
    }
    const afterRes = runCommand([slicBin, "using"], env);
    if (afterRes.exitCode === 0) {
      targetOutput = afterRes.output.replace(ANSI_RE, "");
    }
  }

  const fullPathMatch = /^Full target path: (.+)$/m.exec(targetOutput);
  if (fullPathMatch) {
    return fullPathMatch[1].trim();
  }

  const fallback = path.join(path.dirname(slicBin), "_plugins", target);
  if (target !== "site" && fs.existsSync(fallback) && fs.statSync(fallback).isDirectory()) {
    return fs.realpathSync(fallback);
  }
  return null;
}

function appendOutput(file: string | undefined, pairs: Record<string, string>): void {
  if (!file) return;
  const content = Object.entries(pairs)
    .map(([k, v]) => `${k}=${v}\n`)
    .join("");
  fs.appendFileSync(file, content, "utf8");
}

function buildArtifactName(target: string, env: Record<string, string | undefined>): string {
  const custom = (env.INPUT_ARTIFACT_NAME ?? "").trim();
  if (custom) return custom;
  const php = env.SLIC_PHP_VERSION || "unknown";
  const job = env.GITHUB_JOB || "job";
  const matrixIdx = env.MATRIX_JOB_INDEX || "0";
  const attempt = env.GITHUB_RUN_ATTEMPT || "1";
  const raw = `test-output-${target}-php${php}-${job}-matrix${matrixIdx}-attempt${attempt}`;
  return raw.replace(/[^a-zA-Z0-9._-]/g, "-");
}

export function runBatch(
  env: Record<string, string | undefined> = process.env,
  writeLog: (s: string) => void = (s) => process.stdout.write(s),
): RunBatchResult {
  const slicBin = (env.SLIC_BIN ?? "").trim();
  if (!slicBin) {
    throw new Error("SLIC_BIN is not set. Run the setup-slic action earlier in this job.");
  }

  const target = (env.INPUT_TARGET ?? "").trim() || (env.SLIC_TOOLBOX_TARGET ?? "").trim();
  if (!target) {
    throw new Error("No slic target. Run the setup-slic action earlier in this job, or pass target.");
  }

  const suites = parseSuites(env.INPUT_SUITES ?? "");
  const extraArgs = splitArgs(env.INPUT_SUITE_ARGS ?? "");
  const debug = (env.INPUT_DEBUG ?? "false").trim().toLowerCase() === "true";
  const failFast = (env.INPUT_FAIL_FAST ?? "false").trim().toLowerCase() === "true";

  const runnerTemp = (env.RUNNER_TEMP ?? "").trim() || os.tmpdir();
  const batchRoot = path.join(runnerTemp, "slic-batch");
  const failureDir = path.join(batchRoot, "failures");
  fs.mkdirSync(batchRoot, { recursive: true });
  fs.mkdirSync(failureDir, { recursive: true });

  const projectPath = selectTargetAndResolvePath(slicBin, target, env, writeLog);
  const customOutputPath = (env.INPUT_OUTPUT_PATH ?? "").trim();
  const outputDir = customOutputPath
    ? path.isAbsolute(customOutputPath)
      ? customOutputPath
      : path.resolve(env.GITHUB_WORKSPACE || process.cwd(), customOutputPath)
    : projectPath
      ? path.join(projectPath, "tests", "_output")
      : "";

  const wpDir = (env.SLIC_WP_DIR ?? "").trim() || path.join(path.dirname(slicBin), "_wordpress");
  const wpContentDir = path.join(wpDir, "wp-content");
  const muPluginsDir = path.join(wpContentDir, "mu-plugins");
  const snapshotHostPath = path.join(wpContentDir, SNAPSHOT_FILENAME);

  const isolate = suites.length > 1;
  let muBackupDir: string | null = null;

  if (isolate) {
    assertNotSymlink(wpContentDir, "wp-content");
    const expRes = runCommand([slicBin, "wp", "db", "export", SNAPSHOT_CONTAINER_PATH], env, writeLog);
    if (expRes.exitCode !== 0) {
      throw new Error(`Failed to export baseline WordPress DB snapshot (exit ${expRes.exitCode}).`);
    }

    if (!fs.existsSync(muPluginsDir)) {
      fs.mkdirSync(muPluginsDir, { recursive: true });
    }
    assertNotSymlink(muPluginsDir, "wp-content/mu-plugins");
    muBackupDir = fs.mkdtempSync(path.join(runnerTemp, "slic-mu-plugins-"));
    copyTreeSafe(muPluginsDir, muBackupDir, "wp-content/mu-plugins");
  }

  const results: SuiteResult[] = [];
  const failedSuites: string[] = [];
  let firstFailureCode = 0;

  try {
    let stopped = false;

    for (let i = 0; i < suites.length; i++) {
      const suite = suites[i];
      if (stopped) {
        results.push({ suite, status: "SKIPPED", durationMs: 0, exitCode: null });
        continue;
      }

      writeLog(`::group::Suite ${suite}\n`);
      const started = Date.now();

      try {
        if (isolate && i > 0) {
          const resetRes = runCommand([slicBin, "wp", "db", "reset", "--yes"], env, writeLog);
          if (resetRes.exitCode !== 0) {
            throw new Error(`Failed to reset WordPress DB before suite '${suite}' (exit ${resetRes.exitCode}).`);
          }
          const importRes = runCommand([slicBin, "wp", "db", "import", SNAPSHOT_CONTAINER_PATH], env, writeLog);
          if (importRes.exitCode !== 0) {
            throw new Error(`Failed to import baseline DB snapshot before suite '${suite}' (exit ${importRes.exitCode}).`);
          }

          if (!fs.existsSync(muPluginsDir)) {
            fs.mkdirSync(muPluginsDir, { recursive: true });
          }
          clearDirSafe(muPluginsDir, "wp-content/mu-plugins");
          if (muBackupDir) {
            copyTreeSafe(muBackupDir, muPluginsDir, "mu-plugins backup");
          }
        }

        if (outputDir && fs.existsSync(outputDir)) {
          clearDirSafe(outputDir, "test _output directory");
        }

        const runArgs = [slicBin, "run", suite, ...extraArgs];
        if (debug) {
          runArgs.push("--debug");
        }

        const res = runCommand(runArgs, env, writeLog);
        const durationMs = Date.now() - started;

        if (outputDir) {
          stageJunitReport(outputDir, batchRoot, suite);
        }

        if (res.exitCode === 0) {
          results.push({ suite, status: "PASS", durationMs, exitCode: 0 });
        } else {
          failedSuites.push(suite);
          if (firstFailureCode === 0) firstFailureCode = res.exitCode;
          results.push({ suite, status: "FAIL", durationMs, exitCode: res.exitCode });

          const suiteFailDir = path.join(failureDir, suite);
          fs.mkdirSync(suiteFailDir, { recursive: true });
          fs.writeFileSync(path.join(suiteFailDir, "output.log"), res.output, "utf8");
          if (outputDir && fs.existsSync(outputDir)) {
            const outStat = fs.lstatSync(outputDir);
            if (!outStat.isSymbolicLink() && outStat.isDirectory()) {
              copyTreeSafe(outputDir, path.join(suiteFailDir, "_output"), "failure _output");
            }
          }

          writeLog(`::error::Codeception suite '${suite}' failed with exit code ${res.exitCode}.\n`);
          if (failFast) {
            stopped = true;
          }
        }
      } finally {
        writeLog("::endgroup::\n");
      }
    }
  } finally {
    if (muBackupDir) {
      fs.rmSync(muBackupDir, { recursive: true, force: true });
    }
    if (isolate) {
      try {
        const snapStat = fs.lstatSync(snapshotHostPath);
        if (snapStat.isFile() && !snapStat.isSymbolicLink()) {
          fs.unlinkSync(snapshotHostPath);
        }
      } catch {
        // Ignore if snapshot was never written or already removed.
      }
    }
  }

  const summaryPath = (env.GITHUB_STEP_SUMMARY ?? "").trim();
  if (summaryPath) {
    fs.appendFileSync(
      summaryPath,
      formatSummaryMarkdown(target, env.SLIC_PHP_VERSION ?? "", results),
      "utf8",
    );
  }

  const artifactName = buildArtifactName(target, env);
  appendOutput(env.GITHUB_OUTPUT, {
    "failed-suites": failedSuites.join(","),
    "has-failures": failedSuites.length > 0 ? "true" : "false",
    "junit-dir": batchRoot,
    "failure-dir": failureDir,
    "artifact-name": artifactName,
  });

  return {
    exitCode: firstFailureCode,
    results,
    failedSuites,
    junitDir: batchRoot,
    failureDir,
    artifactName,
  };
}

if (import.meta.main) {
  try {
    const result = runBatch(process.env);
    process.exit(result.exitCode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error::${message}\n`);
    process.exit(1);
  }
}
