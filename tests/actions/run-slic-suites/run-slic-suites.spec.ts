/**
 * Unit tests for run-slic-suites.ts:
 * - multi-suite pass with DB snapshot/reset/import & mu-plugins restore
 * - middle-suite failure with fail-fast: false vs true
 * - symlink safety in mu-plugins & report.xml
 * - JUnit report.xml move + workspace unlink dedup (1x)
 * - GitHub step summary markdown table formatting
 * - missing SLIC_BIN / target / invalid suite error handling
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatSummaryMarkdown,
  parseSuites,
  runBatch,
  splitArgs,
  stageJunitReport,
} from "../../../.github/actions/run-slic-suites/run-slic-suites.ts";

describe("run-slic-suites helpers", () => {
  test("parseSuites splits comma and newline lists and rejects unsafe names", () => {
    expect(parseSuites("integration, wpunit\nsnapshot")).toEqual(["integration", "wpunit", "snapshot"]);
    expect(() => parseSuites("")).toThrow(/No suites specified/);
    expect(() => parseSuites("integration,../evil")).toThrow(/Invalid suite name/);
    expect(() => parseSuites("a/b")).toThrow(/Invalid suite name/);
  });

  test("splitArgs handles whitespace and quoted values", () => {
    expect(splitArgs('--ext DotReporter --group "slow tests"')).toEqual([
      "--ext",
      "DotReporter",
      "--group",
      "slow tests",
    ]);
    expect(() => splitArgs('--group "unterminated')).toThrow(/Unterminated quote/);
  });

  test("formatSummaryMarkdown renders clean table with PASS, FAIL, and SKIPPED rows", () => {
    const md = formatSummaryMarkdown("sfwd-lms", "8.3", [
      { suite: "integration", status: "PASS", durationMs: 65_000, exitCode: 0 },
      { suite: "wpunit", status: "FAIL", durationMs: 12_000, exitCode: 1 },
      { suite: "snapshot", status: "SKIPPED", durationMs: 0, exitCode: null },
    ]);
    expect(md).toContain("### Codeception suites (sfwd-lms, PHP 8.3)");
    expect(md).toContain("| `integration` | PASS | 1m 5s | 0 |");
    expect(md).toContain("| `wpunit` | FAIL | 12s | 1 |");
    expect(md).toContain("| `snapshot` | SKIPPED | - | - |");
  });
});

describe("run-slic-suites batch runner", () => {
  let tmp: string;
  let slicDir: string;
  let wpDir: string;
  let wpContent: string;
  let muPlugins: string;
  let projectDir: string;
  let outputDir: string;
  let runnerTemp: string;
  let githubOutput: string;
  let githubSummary: string;
  let callsLog: string;
  let fakeSlic: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "slic-suites-test-")));
    slicDir = path.join(tmp, "slic");
    wpDir = path.join(slicDir, "_wordpress");
    wpContent = path.join(wpDir, "wp-content");
    muPlugins = path.join(wpContent, "mu-plugins");
    projectDir = path.join(tmp, "sfwd-lms");
    outputDir = path.join(projectDir, "tests", "_output");
    runnerTemp = path.join(tmp, "runner-temp");
    githubOutput = path.join(tmp, "github-output");
    githubSummary = path.join(tmp, "github-summary");
    callsLog = path.join(tmp, "slic-calls.log");

    fs.mkdirSync(muPlugins, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(runnerTemp, { recursive: true });
    fs.writeFileSync(githubOutput, "");
    fs.writeFileSync(githubSummary, "");
    fs.writeFileSync(path.join(muPlugins, "baseline-mu.php"), "<?php // baseline\n");

    fakeSlic = path.join(slicDir, "slic");
    fs.writeFileSync(
      fakeSlic,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${callsLog}"
cmd="\${1:-}"
shift || true
case "$cmd" in
  using)
    echo "Using sfwd-lms"
    echo "Full target path: ${projectDir}"
    ;;
  use)
    echo "Switched to $1"
    ;;
  wp)
    if [ "\${1:-}" = "db" ] && [ "\${2:-}" = "export" ]; then
      echo "-- sql dump" > "${wpContent}/ci-slic-batch-snapshot.sql"
    fi
    ;;
  run)
    suite="$1"
    mkdir -p "${outputDir}"
    printf '<testsuite name="%s" tests="1"/>\\n' "$suite" > "${outputDir}/report.xml"
    printf 'suite %s ran\\n' "$suite"
    # Mutate mu-plugins during suite 1 so we can prove suite 2 gets a clean restore.
    if [ "$suite" = "integration" ]; then
      echo "<?php // dirty" > "${muPlugins}/dirty-from-integration.php"
      echo "<?php // modified" > "${muPlugins}/baseline-mu.php"
    fi
    if [ "$suite" = "wpunit" ]; then
      if [ -f "${muPlugins}/dirty-from-integration.php" ]; then
        echo "LEAKED dirty mu-plugin into wpunit!" >&2
        exit 99
      fi
      if ! grep -q "baseline" "${muPlugins}/baseline-mu.php"; then
        echo "baseline-mu.php was not restored!" >&2
        exit 98
      fi
    fi
    if [ -n "\${FAIL_SUITE:-}" ] && [ "$suite" = "$FAIL_SUITE" ]; then
      echo "failure detail for $suite" >&2
      echo "debug screenshot" > "${outputDir}/fail.txt"
      exit 2
    fi
    ;;
  *)
    echo "unknown command: $cmd" >&2
    exit 1
    ;;
esac
`,
    );
    fs.chmodSync(fakeSlic, 0o755);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function baseEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    return {
      PATH: process.env.PATH,
      SLIC_BIN: fakeSlic,
      SLIC_WP_DIR: wpDir,
      SLIC_TOOLBOX_TARGET: "sfwd-lms",
      SLIC_PHP_VERSION: "8.3",
      RUNNER_TEMP: runnerTemp,
      GITHUB_WORKSPACE: tmp,
      GITHUB_OUTPUT: githubOutput,
      GITHUB_STEP_SUMMARY: githubSummary,
      GITHUB_JOB: "php-tests",
      GITHUB_RUN_ATTEMPT: "1",
      MATRIX_JOB_INDEX: "0",
      INPUT_SUITES: "integration,wpunit,snapshot",
      INPUT_DEBUG: "false",
      INPUT_FAIL_FAST: "false",
      INPUT_SUITE_ARGS: "",
      ...overrides,
    };
  }

  function runQuiet(overrides: Record<string, string | undefined> = {}) {
    let logs = "";
    const result = runBatch(baseEnv(overrides), (s) => {
      logs += s;
    });
    return { result, logs };
  }

  test("runs all suites with DB isolation, mu-plugins restore, 1x JUnit dedup, and summary table", () => {
    const { result: res, logs } = runQuiet({ INPUT_SUITE_ARGS: "--ext DotReporter", INPUT_DEBUG: "true" });
    expect(logs).toContain("::group::Suite integration");
    expect(logs).toContain("::endgroup::");

    expect(res.exitCode).toBe(0);
    expect(res.failedSuites).toEqual([]);
    expect(res.results.map((r) => [r.suite, r.status, r.exitCode])).toEqual([
      ["integration", "PASS", 0],
      ["wpunit", "PASS", 0],
      ["snapshot", "PASS", 0],
    ]);

    const calls = fs.readFileSync(callsLog, "utf8").trim().split("\n");
    expect(calls.filter((c) => c === "wp db export /var/www/html/wp-content/ci-slic-batch-snapshot.sql").length).toBe(1);
    expect(calls.filter((c) => c === "wp db reset --yes").length).toBe(2);
    expect(calls.filter((c) => c === "wp db import /var/www/html/wp-content/ci-slic-batch-snapshot.sql").length).toBe(2);
    expect(calls).toContain("run integration --ext DotReporter --debug");
    expect(calls).toContain("run wpunit --ext DotReporter --debug");
    expect(calls).toContain("run snapshot --ext DotReporter --debug");

    // Snapshot file cleaned up after batch.
    expect(fs.existsSync(path.join(wpContent, "ci-slic-batch-snapshot.sql"))).toBe(false);

    // Exact 1x JUnit staging: moved to RUNNER_TEMP/slic-batch/<suite>/report.xml and unlinked from workspace.
    expect(fs.existsSync(path.join(outputDir, "report.xml"))).toBe(false);
    for (const suite of ["integration", "wpunit", "snapshot"]) {
      const staged = path.join(runnerTemp, "slic-batch", suite, "report.xml");
      expect(fs.existsSync(staged)).toBe(true);
      expect(fs.readFileSync(staged, "utf8")).toContain(`name="${suite}"`);
    }

    const summary = fs.readFileSync(githubSummary, "utf8");
    expect(summary).toContain("| `integration` | PASS |");
    expect(summary).toContain("| `wpunit` | PASS |");
    expect(summary).toContain("| `snapshot` | PASS |");
  });

  test("continues remaining suites on middle-suite failure when fail-fast is false", () => {
    const { result: res, logs } = runQuiet({ FAIL_SUITE: "wpunit", INPUT_FAIL_FAST: "false" });
    expect(logs).toContain("::error::Codeception suite 'wpunit' failed with exit code 2.");

    expect(res.exitCode).toBe(2);
    expect(res.failedSuites).toEqual(["wpunit"]);
    expect(res.results.map((r) => [r.suite, r.status, r.exitCode])).toEqual([
      ["integration", "PASS", 0],
      ["wpunit", "FAIL", 2],
      ["snapshot", "PASS", 0],
    ]);

    // Failure log and _output artifact captured for failing suite only.
    const failLog = path.join(res.failureDir, "wpunit", "output.log");
    expect(fs.existsSync(failLog)).toBe(true);
    expect(fs.readFileSync(failLog, "utf8")).toContain("failure detail for wpunit");
    expect(fs.existsSync(path.join(res.failureDir, "wpunit", "_output", "fail.txt"))).toBe(true);
    expect(fs.existsSync(path.join(res.failureDir, "integration"))).toBe(false);

    const out = fs.readFileSync(githubOutput, "utf8");
    expect(out).toContain("failed-suites=wpunit\n");
    expect(out).toContain("has-failures=true\n");
  });

  test("stops after middle-suite failure when fail-fast is true and marks remaining suites SKIPPED", () => {
    const { result: res } = runQuiet({ FAIL_SUITE: "wpunit", INPUT_FAIL_FAST: "true" });

    expect(res.exitCode).toBe(2);
    expect(res.failedSuites).toEqual(["wpunit"]);
    expect(res.results.map((r) => [r.suite, r.status, r.exitCode])).toEqual([
      ["integration", "PASS", 0],
      ["wpunit", "FAIL", 2],
      ["snapshot", "SKIPPED", null],
    ]);

    const calls = fs.readFileSync(callsLog, "utf8");
    expect(calls).not.toContain("run snapshot");
  });

  test("refuses symlinked entries inside wp-content/mu-plugins", () => {
    fs.symlinkSync("/etc/hosts", path.join(muPlugins, "evil-link.php"));
    expect(() => runQuiet()).toThrow(/Refusing to operate on symlinked/);
  });

  test("refuses symlinked report.xml in stageJunitReport", () => {
    fs.symlinkSync("/etc/hosts", path.join(outputDir, "report.xml"));
    expect(() => stageJunitReport(outputDir, path.join(runnerTemp, "junit"), "wpunit")).toThrow(
      /Refusing to stage non-regular report\.xml/,
    );
  });

  test("fails cleanly when SLIC_BIN is missing", () => {
    expect(() => runQuiet({ SLIC_BIN: "" })).toThrow(/SLIC_BIN is not set/);
  });

  test("fails cleanly when target is missing", () => {
    expect(() => runQuiet({ SLIC_TOOLBOX_TARGET: "", INPUT_TARGET: "" })).toThrow(/No slic target/);
  });

  test("skips DB snapshot overhead when running a single suite", () => {
    const { result: res } = runQuiet({ INPUT_SUITES: "wpunit" });
    expect(res.exitCode).toBe(0);
    const calls = fs.readFileSync(callsLog, "utf8");
    expect(calls).not.toContain("wp db export");
    expect(calls).not.toContain("wp db reset");
  });
});
