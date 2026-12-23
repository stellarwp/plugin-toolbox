#!/usr/bin/env bun
/**
 * Batch runner for Codeception suites on a single booted slic stack.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SUITE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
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

  const seen = new Set<string>();
  for (const suite of suites) {
    if (!SUITE_NAME_RE.test(suite)) {
      throw new Error(
        `Invalid suite name '${suite}': must start with a letter or digit and contain only letters, digits, '.', '_' and '-'.`,
      );
    }
    if (seen.has(suite)) {
      throw new Error(`Duplicate suite name '${suite}' in batch.`);
    }
    seen.add(suite);
  }
  return suites;
}

export function splitArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escape) {
      current += ch;
      hasToken = true;
      escape = false;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
        current += raw[i + 1];
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (escape) {
    throw new Error("Trailing backslash in suite-args.");
  }
  if (quote) {
    throw new Error("Unterminated quote in suite-args.");
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

export function extractXmlReportFilename(extraArgs: string[]): { hasXmlArg: boolean; filename: string } {
  let hasXmlArg = false;
  let filename = "report.xml";
  for (const arg of extraArgs) {
    if (arg === "--xml") {
      hasXmlArg = true;
      filename = "report.xml";
    } else if (arg.startsWith("--xml=")) {
      hasXmlArg = true;
      const custom = arg.slice("--xml=".length);
      if (custom === "") {
        filename = "report.xml";
      } else {
        if (
          custom === "." ||
          custom === ".." ||
          custom.includes("/") ||
          custom.includes("\\") ||
          custom.includes("\0")
        ) {
          throw new Error(`Invalid --xml filename '${custom}': must be a plain filename inside the output directory.`);
        }
        filename = custom;
      }
    }
  }
  return { hasXmlArg, filename };
}

function assertNotSymlink(targetPath: string, label: string): fs.Stats {
  const st = fs.lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symlinked ${label}: ${targetPath}`);
  }
  return st;
}

function assertNoSymlinkBetween(root: string, targetPath: string, label: string): void {
  const rel = path.relative(root, targetPath);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing to use ${label} outside ${root}: ${targetPath}`);
  }
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to operate through symlinked ${label} path: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
      throw error;
    }
  }
}

function isSubpath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export interface SafeOutputTarget {
  dir: string;
  root: string;
}

export function resolveSafeOutputDir(
  customOutputPath: string,
  projectPath: string | null,
  workspace: string,
  runnerTemp: string,
): SafeOutputTarget {
  const realWorkspace = fs.realpathSync(workspace);
  const realRunnerTemp = fs.realpathSync(runnerTemp);
  const realProject = projectPath ? fs.realpathSync(projectPath) : null;

  let candidate: string;
  if (!customOutputPath) {
    if (!realProject) {
      throw new Error("Slic did not report the project path. Supply `output-path` for test output and JUnit staging.");
    }
    candidate = path.join(realProject, "tests", "_output");
  } else {
    candidate = path.isAbsolute(customOutputPath)
      ? path.resolve(customOutputPath)
      : path.resolve(realWorkspace, customOutputPath);
  }

  if (realProject && (candidate === realProject || isSubpath(candidate, realProject))) {
    throw new Error(`Refusing to clear unsafe output-path (cannot be project root or an ancestor of it): ${candidate}`);
  }
  if (
    candidate === path.parse(candidate).root ||
    candidate === realWorkspace ||
    candidate === realRunnerTemp ||
    isSubpath(candidate, realWorkspace)
  ) {
    throw new Error(
      `Refusing to clear unsafe output-path (cannot be root, workspace, RUNNER_TEMP, or an ancestor of the workspace): ${candidate}`,
    );
  }

  const base = path.basename(candidate);
  const isDedicatedName = /^(_output|output|test-output|tests-output|codeception-output)$/i.test(base);
  const trustedRoots = [realRunnerTemp, realWorkspace, realProject].filter((r): r is string => Boolean(r));
  const outermostRoot = trustedRoots
    .filter((root) => isSubpath(root, candidate))
    .sort((a, b) => a.length - b.length)[0];

  if (!outermostRoot) {
    throw new Error(`Refusing to clear output-path outside workspace, project, or RUNNER_TEMP: ${candidate}`);
  }

  const insideProjectOrWorkspace =
    (realProject !== null && isSubpath(realProject, candidate)) || isSubpath(realWorkspace, candidate);

  if (insideProjectOrWorkspace && !isDedicatedName) {
    throw new Error(
      `Refusing to clear non-output directory '${candidate}': output-path inside a workspace must target a dedicated output directory (for example tests/_output).`,
    );
  }

  assertNoSymlinkBetween(outermostRoot, candidate, "output-path");
  return { dir: candidate, root: outermostRoot };
}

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

function copyFailureOutputSafe(src: string, dst: string, writeLog: (s: string) => void): void {
  const srcStat = fs.lstatSync(src);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    writeLog(`::warning::Skipping non-directory failure output path: ${src}\n`);
    return;
  }
  fs.mkdirSync(dst, { recursive: true });

  for (const entry of fs.readdirSync(src)) {
    const srcEntry = path.join(src, entry);
    const dstEntry = path.join(dst, entry);
    const st = fs.lstatSync(srcEntry);

    if (st.isSymbolicLink()) {
      writeLog(`::warning::Skipping symlinked entry in failure _output: ${entry}\n`);
      continue;
    }
    if (st.isDirectory()) {
      copyFailureOutputSafe(srcEntry, dstEntry, writeLog);
    } else if (st.isFile()) {
      fs.copyFileSync(srcEntry, dstEntry);
    } else {
      writeLog(`::warning::Skipping non-regular entry in failure _output: ${entry}\n`);
    }
  }
}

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
export function stageJunitReport(
  outputDir: string,
  junitRoot: string,
  suite: string,
  xmlFilename = "report.xml",
): boolean {
  if (!fs.existsSync(outputDir)) return false;
  const outStat = fs.lstatSync(outputDir);
  if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
    throw new Error(`Refusing to stage JUnit report from non-directory output path: ${outputDir}`);
  }

  const reportSrc = path.join(outputDir, xmlFilename);
  let reportStat: fs.Stats;
  try {
    reportStat = fs.lstatSync(reportSrc);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }

  if (reportStat.isSymbolicLink() || !reportStat.isFile()) {
    throw new Error(`Refusing to stage non-regular ${xmlFilename}: ${reportSrc}`);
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

async function runCommand(
  cmd: string[],
  env: Record<string, string | undefined>,
  streamLog?: (s: string) => void,
): Promise<{ exitCode: number; output: string; stdout: string }> {
  const proc = Bun.spawn(cmd, {
    env: env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  let stdout = "";
  const forward = async (stream: ReadableStream<Uint8Array>, isStdout: boolean) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      output += text;
      if (isStdout) stdout += text;
      streamLog?.(text);
    }
    const tail = decoder.decode();
    output += tail;
    if (isStdout) stdout += tail;
    if (tail) streamLog?.(tail);
  };
  await Promise.all([forward(proc.stdout, true), forward(proc.stderr, false)]);
  const exitCode = await proc.exited;
  return { exitCode: exitCode ?? 1, output, stdout };
}

async function selectTargetAndResolvePath(
  slicBin: string,
  target: string,
  env: Record<string, string | undefined>,
  writeLog: (s: string) => void,
): Promise<string | null> {
  const usingRes = await runCommand([slicBin, "using"], env);
  if (usingRes.exitCode !== 0) {
    throw new Error(`slic using failed (exit ${usingRes.exitCode}): ${usingRes.output.trim()}`);
  }
  const cleanUsing = usingRes.stdout.replace(ANSI_RE, "");
  const currentMatch = /^Using (.+)$/m.exec(cleanUsing);
  let targetOutput = cleanUsing;

  if (!currentMatch || currentMatch[1].trim() !== target) {
    const useRes = await runCommand([slicBin, "use", target], env, writeLog);
    if (useRes.exitCode !== 0) {
      throw new Error(`slic use ${target} failed (exit ${useRes.exitCode})`);
    }
    const afterRes = await runCommand([slicBin, "using"], env);
    if (afterRes.exitCode !== 0) {
      throw new Error(`slic using failed after selecting '${target}' (exit ${afterRes.exitCode})`);
    }
    targetOutput = afterRes.stdout.replace(ANSI_RE, "");
    const verifiedMatch = /^Using (.+)$/m.exec(targetOutput);
    if (!verifiedMatch || verifiedMatch[1].trim() !== target) {
      throw new Error(
        `slic target verification failed: expected '${target}', got '${verifiedMatch ? verifiedMatch[1].trim() : "none"}'`,
      );
    }
  }

  const fullPathMatch = /^Full target path: (.+)$/m.exec(targetOutput);
  if (fullPathMatch) {
    return fullPathMatch[1].trim();
  }

  if (target !== "site") {
    const slicDir = path.dirname(slicBin);
    const wpDir = (env.SLIC_WP_DIR ?? "").trim() || path.join(slicDir, "_wordpress");
    const candidates = [
      path.join(slicDir, "_plugins", target),
      path.join(slicDir, "_themes", target),
      path.join(wpDir, "wp-content", "themes", target),
    ];
    const resolved = new Set<string>();
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        resolved.add(fs.realpathSync(candidate));
      }
    }
    if (resolved.size === 1) {
      return [...resolved][0];
    }
    if (resolved.size > 1) {
      throw new Error(
        `Ambiguous slic target '${target}' matched multiple directories (${[...resolved].join(", ")}). Supply \`output-path\` explicitly.`,
      );
    }
  }
  return null;
}

function appendOutput(file: string | undefined, pairs: Record<string, string>): void {
  if (!file) return;
  const content = Object.entries(pairs)
    .map(([k, v]) => `${k}=${v.replace(/[\r\n]/g, "")}\n`)
    .join("");
  fs.appendFileSync(file, content, "utf8");
}

function buildInvocationId(env: Record<string, string | undefined>): string {
  const ghOut = (env.GITHUB_OUTPUT ?? "").trim();
  const suffix = crypto.randomBytes(4).toString("hex");
  if (ghOut) {
    const base = path.basename(ghOut).replace(/^set_output_/, "");
    return `${base}-${suffix}`.replace(/[^a-zA-Z0-9._-]/g, "-");
  }
  return suffix;
}

function buildArtifactName(
  target: string,
  invocationId: string,
  env: Record<string, string | undefined>,
): string {
  const custom = (env.INPUT_ARTIFACT_NAME ?? "").trim().replace(/[\r\n]/g, "");
  if (custom) return custom;
  const php = env.SLIC_PHP_VERSION || "unknown";
  const job = env.GITHUB_JOB || "job";
  const matrixIdx = env.MATRIX_JOB_INDEX || "0";
  const attempt = env.GITHUB_RUN_ATTEMPT || "1";
  const raw = `test-output-${target}-php${php}-${job}-matrix${matrixIdx}-attempt${attempt}-${invocationId}`;
  return raw.replace(/[^a-zA-Z0-9._-]/g, "-");
}

export async function runBatch(
  env: Record<string, string | undefined> = process.env,
  writeLog: (s: string) => void = (s) => process.stdout.write(s),
): Promise<RunBatchResult> {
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
  const workspace = (env.GITHUB_WORKSPACE ?? "").trim() || process.cwd();
  const invocationId = buildInvocationId(env);
  const batchRoot = path.join(runnerTemp, "slic-batch", invocationId);
  const junitDir = path.join(batchRoot, "junit");
  const failureDir = path.join(batchRoot, "failures");
  fs.mkdirSync(junitDir, { recursive: true });
  fs.mkdirSync(failureDir, { recursive: true });

  const projectPath = await selectTargetAndResolvePath(slicBin, target, env, writeLog);
  const customOutputPath = (env.INPUT_OUTPUT_PATH ?? "").trim();
  const outputTarget = resolveSafeOutputDir(customOutputPath, projectPath, workspace, runnerTemp);
  const outputDir = outputTarget.dir;

  const wpDir = fs.realpathSync((env.SLIC_WP_DIR ?? "").trim() || path.join(path.dirname(slicBin), "_wordpress"));
  const wpContentDir = path.join(wpDir, "wp-content");
  const muPluginsDir = path.join(wpContentDir, "mu-plugins");
  const snapshotFilename = `ci-slic-batch-snapshot-${invocationId}.sql`;
  const snapshotContainerPath = `/var/www/html/wp-content/${snapshotFilename}`;
  const snapshotHostPath = path.join(wpContentDir, snapshotFilename);

  const isolate = suites.length > 1;
  let muBackupDir: string | null = null;
  let dbBackupDir: string | null = null;
  let privateSnapshotPath: string | null = null;

  const removeWpFile = (hostPath: string) => {
    try {
      assertNoSymlinkBetween(wpDir, wpContentDir, "wp-content");
      const snapStat = fs.lstatSync(hostPath);
      if (snapStat.isFile() && !snapStat.isSymbolicLink()) {
        fs.unlinkSync(hostPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        writeLog(`::warning::Could not remove temporary DB snapshot: ${(error as Error).message}\n`);
      }
    }
  };

  const results: SuiteResult[] = [];
  const failedSuites: string[] = [];
  let firstFailureCode = 0;
  const artifactName = buildArtifactName(target, invocationId, env);

  const { hasXmlArg, filename: xmlFilename } = extractXmlReportFilename(extraArgs);

  try {
    if (isolate) {
      assertNoSymlinkBetween(wpDir, wpContentDir, "wp-content");
      const expRes = await runCommand([slicBin, "wp", "db", "export", snapshotContainerPath], env, writeLog);
      if (expRes.exitCode !== 0) {
        removeWpFile(snapshotHostPath);
        throw new Error(`Failed to export baseline WordPress DB snapshot (exit ${expRes.exitCode}).`);
      }

      try {
        const expStat = assertNotSymlink(snapshotHostPath, "exported DB snapshot");
        if (!expStat.isFile() || expStat.size === 0) {
          throw new Error(`Exported baseline WordPress DB snapshot is missing or empty: ${snapshotHostPath}`);
        }
        dbBackupDir = fs.mkdtempSync(path.join(runnerTemp, "slic-db-snapshot-"));
        privateSnapshotPath = path.join(dbBackupDir, "baseline.sql");
        fs.copyFileSync(snapshotHostPath, privateSnapshotPath);
      } finally {
        removeWpFile(snapshotHostPath);
      }

      if (!fs.existsSync(muPluginsDir)) {
        fs.mkdirSync(muPluginsDir, { recursive: true });
      }
      assertNoSymlinkBetween(wpDir, muPluginsDir, "wp-content/mu-plugins");
      muBackupDir = fs.mkdtempSync(path.join(runnerTemp, "slic-mu-plugins-"));
      copyTreeSafe(muPluginsDir, muBackupDir, "wp-content/mu-plugins");
    }

    let stopped = false;

    for (let i = 0; i < suites.length; i++) {
      const suite = suites[i];
      if (stopped) {
        results.push({ suite, status: "SKIPPED", durationMs: 0, exitCode: null });
        continue;
      }

      writeLog(`::group::Suite ${suite}\n`);
      const started = Date.now();
      let recorded = false;

      try {
        if (isolate && i > 0) {
          if (!privateSnapshotPath) {
            throw new Error(`Private baseline DB snapshot path is missing before suite '${suite}'.`);
          }
          const backupStat = assertNotSymlink(privateSnapshotPath, "private baseline DB snapshot");
          if (!backupStat.isFile() || backupStat.size === 0) {
            throw new Error(`Private baseline DB snapshot is missing or empty before suite '${suite}'.`);
          }

          assertNoSymlinkBetween(wpDir, wpContentDir, "wp-content");
          const restoreFilename = `ci-slic-batch-restore-${invocationId}-${i}-${crypto.randomBytes(4).toString("hex")}.sql`;
          const restoreHostPath = path.join(wpContentDir, restoreFilename);
          const restoreContainerPath = `/var/www/html/wp-content/${restoreFilename}`;
          const exclusiveFlags =
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
          let createdRestore = false;
          try {
            const fd = fs.openSync(restoreHostPath, exclusiveFlags, 0o644);
            createdRestore = true;
            try {
              fs.writeFileSync(fd, fs.readFileSync(privateSnapshotPath));
            } finally {
              fs.closeSync(fd);
            }
            const resetRes = await runCommand([slicBin, "wp", "db", "reset", "--yes"], env, writeLog);
            if (resetRes.exitCode !== 0) {
              throw new Error(`Failed to reset WordPress DB before suite '${suite}' (exit ${resetRes.exitCode}).`);
            }
            const importRes = await runCommand([slicBin, "wp", "db", "import", restoreContainerPath], env, writeLog);
            if (importRes.exitCode !== 0) {
              throw new Error(`Failed to import baseline DB snapshot before suite '${suite}' (exit ${importRes.exitCode}).`);
            }
          } finally {
            if (createdRestore) {
              removeWpFile(restoreHostPath);
            }
          }

          if (!fs.existsSync(muPluginsDir)) {
            fs.mkdirSync(muPluginsDir, { recursive: true });
          }
          assertNoSymlinkBetween(wpDir, muPluginsDir, "wp-content/mu-plugins");
          clearDirSafe(muPluginsDir, "wp-content/mu-plugins");
          if (muBackupDir) {
            copyTreeSafe(muBackupDir, muPluginsDir, "mu-plugins backup");
          }
        }

        assertNoSymlinkBetween(outputTarget.root, outputDir, "output-path");
        if (fs.existsSync(outputDir)) {
          clearDirSafe(outputDir, "test _output directory");
        }

        const runArgs = [slicBin, "run", suite, ...extraArgs];
        if (!hasXmlArg) {
          runArgs.push("--xml");
        }
        if (debug) {
          runArgs.push("--debug");
        }

        const res = await runCommand(runArgs, env, writeLog);
        const durationMs = Date.now() - started;

        assertNoSymlinkBetween(outputTarget.root, outputDir, "output-path");
        const stagedJunit = stageJunitReport(outputDir, junitDir, suite, xmlFilename);
        if (!stagedJunit && res.exitCode === 0) {
          writeLog(`::warning::Suite '${suite}' passed without writing ${xmlFilename}.\n`);
        }

        if (res.exitCode === 0) {
          results.push({ suite, status: "PASS", durationMs, exitCode: 0 });
          recorded = true;
        } else {
          failedSuites.push(suite);
          if (firstFailureCode === 0) firstFailureCode = res.exitCode;
          results.push({ suite, status: "FAIL", durationMs, exitCode: res.exitCode });
          recorded = true;
          if (failFast) {
            stopped = true;
          }
          writeLog(`::error::Codeception suite '${suite}' failed with exit code ${res.exitCode}.\n`);

          const suiteFailDir = path.join(failureDir, suite);
          try {
            fs.mkdirSync(suiteFailDir, { recursive: true });
            fs.writeFileSync(path.join(suiteFailDir, "output.log"), res.output, "utf8");
          } catch (logError) {
            writeLog(
              `::warning::Failed to persist failure log for '${suite}': ${(logError as Error).message}\n`,
            );
          }
          try {
            assertNoSymlinkBetween(outputTarget.root, outputDir, "output-path");
            if (fs.existsSync(outputDir)) {
              copyFailureOutputSafe(outputDir, path.join(suiteFailDir, "_output"), writeLog);
            }
          } catch (copyError) {
            writeLog(
              `::warning::Failed to copy failure _output for '${suite}': ${(copyError as Error).message}\n`,
            );
          }
        }
      } catch (error) {
        if (!recorded) {
          const durationMs = Date.now() - started;
          const message = error instanceof Error ? error.message : String(error);
          failedSuites.push(suite);
          if (firstFailureCode === 0) firstFailureCode = 1;
          results.push({ suite, status: "FAIL", durationMs, exitCode: 1 });
          if (failFast) {
            stopped = true;
          }
          writeLog(`::error::Suite '${suite}' aborted: ${message}\n`);

          const suiteFailDir = path.join(failureDir, suite);
          try {
            fs.mkdirSync(suiteFailDir, { recursive: true });
            fs.writeFileSync(path.join(suiteFailDir, "output.log"), `${message}\n`, "utf8");
          } catch (logError) {
            writeLog(
              `::warning::Failed to persist abort log for '${suite}': ${(logError as Error).message}\n`,
            );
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
    if (dbBackupDir) {
      fs.rmSync(dbBackupDir, { recursive: true, force: true });
    }
    if (isolate) {
      removeWpFile(snapshotHostPath);
    }

    if (results.length > 0) {
      const summaryPath = (env.GITHUB_STEP_SUMMARY ?? "").trim();
      if (summaryPath) {
        fs.appendFileSync(
          summaryPath,
          formatSummaryMarkdown(target, env.SLIC_PHP_VERSION ?? "", results),
          "utf8",
        );
      }
    }

    appendOutput(env.GITHUB_OUTPUT, {
      "failed-suites": failedSuites.join(","),
      "has-failures": failedSuites.length > 0 ? "true" : "false",
      "junit-dir": junitDir,
      "failure-dir": failureDir,
      "artifact-name": artifactName,
    });
  }

  return {
    exitCode: firstFailureCode,
    results,
    failedSuites,
    junitDir,
    failureDir,
    artifactName,
  };
}

if (import.meta.main) {
  try {
    const result = await runBatch(process.env);
    process.exit(result.exitCode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error::${message}\n`);
    process.exit(1);
  }
}
