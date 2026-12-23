import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatSummaryMarkdown,
  parseSuites,
  resolveSafeOutputDir,
  runBatch,
  splitArgs,
  stageJunitReport,
} from "../../../.github/actions/run-slic-suites/run-slic-suites.ts";

describe("run-slic-suites helpers", () => {
  test("parseSuites splits comma and newline lists and rejects unsafe or duplicate names", () => {
    expect(parseSuites("integration, wpunit\nsnapshot")).toEqual(["integration", "wpunit", "snapshot"]);
    expect(() => parseSuites("")).toThrow(/No suites specified/);
    expect(() => parseSuites("integration,../evil")).toThrow(/Invalid suite name/);
    expect(() => parseSuites("a/b")).toThrow(/Invalid suite name/);
    expect(() => parseSuites("--help")).toThrow(/Invalid suite name/);
    expect(() => parseSuites("wpunit,wpunit")).toThrow(/Duplicate suite name/);
  });

  test("splitArgs handles whitespace, empty quoted values, namespaces, and errors", () => {
    expect(splitArgs('--ext DotReporter --group "slow tests" --empty ""')).toEqual([
      "--ext",
      "DotReporter",
      "--group",
      "slow tests",
      "--empty",
      "",
    ]);
    expect(splitArgs('--ext "My\\Custom\\Extension" --label "a \\"quoted\\" \\\\path"')).toEqual([
      "--ext",
      "My\\Custom\\Extension",
      "--label",
      'a "quoted" \\path',
    ]);
    expect(() => splitArgs('--group "unterminated')).toThrow(/Unterminated quote/);
    expect(() => splitArgs("--trailing \\")).toThrow(/Trailing backslash/);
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
    if [ -n "\${FAIL_SECOND_USING:-}" ] && [ -f "${tmp}/used-once" ]; then
      exit 1
    fi
    if [ -n "\${NO_PROJECT_PATH:-}" ]; then
      echo "Using \${SLIC_TOOLBOX_TARGET:-site}"
      exit 0
    fi
    if [ -n "\${INTERLEAVED_STDERR:-}" ]; then
      printf 'Using sfwd-lms\nFull target path: %s' "${projectDir}"
      echo "stderr diagnostic noise" >&2
      printf '\n'
      exit 0
    fi
    if [ -n "\${INITIAL_TARGET:-}" ] && [ ! -f "${tmp}/used-once" ]; then
      echo "Using \${INITIAL_TARGET}"
      echo "Full target path: ${tmp}/other-project"
    else
      echo "Using sfwd-lms"
      echo "Full target path: ${projectDir}"
    fi
    ;;
  use)
    touch "${tmp}/used-once"
    echo "Switched to $1"
    ;;
  wp)
    if [ "\${1:-}" = "db" ] && [ "\${2:-}" = "export" ]; then
      snap_name=$(basename "$3")
      echo "-- sql dump" > "${wpContent}/$snap_name"
    fi
    if [ "\${1:-}" = "db" ] && [ "\${2:-}" = "import" ]; then
      snap_name=$(basename "$3")
      if [ ! -s "${wpContent}/$snap_name" ]; then
        echo "missing sql dump" >&2
        exit 8
      fi
    fi
    if [ "\${1:-}" = "db" ] && [ "\${2:-}" = "reset" ] && [ -n "\${FAIL_DB_RESET:-}" ]; then
      echo "db reset boom" >&2
      exit 7
    fi
    ;;
  run)
    suite="$1"
    shift || true
    xml_file="report.xml"
    for arg in "$@"; do
      case "$arg" in
        --xml=*) xml_file="\${arg#--xml=}" ;;
      esac
    done
    mkdir -p "${outputDir}"
    if [ -z "\${NO_XML_REPORT:-}" ]; then
      printf '<testsuite name="%s" tests="1"/>\\n' "$suite" > "${outputDir}/$xml_file"
    fi
    printf 'suite %s ran\\n' "$suite"
    if [ "$suite" = "integration" ]; then
      echo "<?php // dirty" > "${muPlugins}/dirty-from-integration.php"
      echo "<?php // modified" > "${muPlugins}/baseline-mu.php"
      if [ -n "\${WIPE_WP_CONTENT_SQL:-}" ]; then
        rm -f "${wpContent}"/*.sql
      fi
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
      if [ -n "\${SYMLINK_IN_OUTPUT:-}" ]; then
        ln -s /etc/hosts "${outputDir}/sneaky-link"
      fi
      if [ -n "\${LOCK_FAILURE_DIR:-}" ]; then
        for d in "${runnerTemp}"/slic-batch/*/failures; do
          printf 'blocker' > "$d/$suite"
        done
      fi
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

  async function runQuiet(overrides: Record<string, string | undefined> = {}) {
    let logs = "";
    const result = await runBatch(baseEnv(overrides), (s) => {
      logs += s;
    });
    return { result, logs };
  }

  test("runs all suites with DB isolation, mu-plugins restore, 1x JUnit dedup, and summary table", async () => {
    const { result: res, logs } = await runQuiet({ INPUT_SUITE_ARGS: "--ext DotReporter", INPUT_DEBUG: "true" });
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
    expect(calls.filter((c) => c.startsWith("wp db export /var/www/html/wp-content/ci-slic-batch-snapshot-")).length).toBe(1);
    expect(calls.filter((c) => c === "wp db reset --yes").length).toBe(2);
    const imports = calls.filter((c) => c.startsWith("wp db import /var/www/html/wp-content/ci-slic-batch-restore-"));
    expect(imports.length).toBe(2);
    expect(imports[0]).not.toBe(imports[1]);
    expect(calls).toContain("run integration --ext DotReporter --xml --debug");
    expect(calls).toContain("run wpunit --ext DotReporter --xml --debug");
    expect(calls).toContain("run snapshot --ext DotReporter --xml --debug");

    expect(path.basename(res.junitDir)).toBe("junit");
    expect(path.basename(res.failureDir)).toBe("failures");
    expect(res.failureDir.startsWith(res.junitDir + path.sep)).toBe(false);

    // Snapshot file cleaned up after batch.
    const leftoverSql = fs.readdirSync(wpContent).filter((f) => f.endsWith(".sql"));
    expect(leftoverSql).toEqual([]);

    expect(fs.existsSync(path.join(outputDir, "report.xml"))).toBe(false);
    for (const suite of ["integration", "wpunit", "snapshot"]) {
      const staged = path.join(res.junitDir, suite, "report.xml");
      expect(fs.existsSync(staged)).toBe(true);
      expect(fs.readFileSync(staged, "utf8")).toContain(`name="${suite}"`);
    }

    const summary = fs.readFileSync(githubSummary, "utf8");
    expect(summary).toContain("| `integration` | PASS |");
    expect(summary).toContain("| `wpunit` | PASS |");
    expect(summary).toContain("| `snapshot` | PASS |");
  });

  test("continues remaining suites on middle-suite failure and skips symlinks in failure _output", async () => {
    const { result: res, logs } = await runQuiet({
      FAIL_SUITE: "wpunit",
      SYMLINK_IN_OUTPUT: "1",
      INPUT_FAIL_FAST: "false",
    });
    expect(logs).toContain("::error::Codeception suite 'wpunit' failed with exit code 2.");
    expect(logs).toContain("Skipping symlinked entry in failure _output: sneaky-link");

    expect(res.exitCode).toBe(2);
    expect(res.failedSuites).toEqual(["wpunit"]);
    expect(res.results.map((r) => [r.suite, r.status, r.exitCode])).toEqual([
      ["integration", "PASS", 0],
      ["wpunit", "FAIL", 2],
      ["snapshot", "PASS", 0],
    ]);

    const failLog = path.join(res.failureDir, "wpunit", "output.log");
    expect(fs.existsSync(failLog)).toBe(true);
    expect(fs.readFileSync(failLog, "utf8")).toContain("failure detail for wpunit");
    expect(fs.existsSync(path.join(res.failureDir, "wpunit", "_output", "fail.txt"))).toBe(true);
    expect(fs.existsSync(path.join(res.failureDir, "wpunit", "_output", "sneaky-link"))).toBe(false);
    expect(fs.existsSync(path.join(res.failureDir, "integration"))).toBe(false);

    const out = fs.readFileSync(githubOutput, "utf8");
    expect(out).toContain("failed-suites=wpunit\n");
    expect(out).toContain("has-failures=true\n");
  });

  test("records mid-batch DB reset failure and still writes summary and GITHUB_OUTPUT", async () => {
    const { result: res } = await runQuiet({ FAIL_SUITE: "integration", FAIL_DB_RESET: "1" });
    expect(res.exitCode).toBe(2);
    expect(res.failedSuites).toEqual(["integration", "wpunit", "snapshot"]);

    const summary = fs.readFileSync(githubSummary, "utf8");
    expect(summary).toContain("| `integration` | FAIL |");
    expect(summary).toContain("| `wpunit` | FAIL |");
    const out = fs.readFileSync(githubOutput, "utf8");
    expect(out).toContain("has-failures=true\n");
    expect(fs.existsSync(path.join(res.failureDir, "integration", "output.log"))).toBe(true);
  });

  test("stops after middle-suite failure when fail-fast is true and marks remaining suites SKIPPED", async () => {
    const { result: res } = await runQuiet({ FAIL_SUITE: "wpunit", INPUT_FAIL_FAST: "true" });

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

  test("refuses symlinked entries inside wp-content/mu-plugins and cleans up DB snapshot", async () => {
    fs.symlinkSync("/etc/hosts", path.join(muPlugins, "evil-link.php"));
    await expect(runQuiet()).rejects.toThrow(/Refusing to operate on symlinked/);
    const leftoverSql = fs.readdirSync(wpContent).filter((f) => f.endsWith(".sql"));
    expect(leftoverSql).toEqual([]);
  });

  test("refuses unsafe output-path (workspace root, workspace ancestor, project root, parent of project, non-output tests or OutputFormatter dir, outside workspace, or symlinked ancestor)", async () => {
    const testsDir = path.join(projectDir, "tests");
    const keepFile = path.join(testsDir, "ImportantTest.php");
    fs.writeFileSync(keepFile, "<?php // must survive\n");
    const outputFormatterDir = path.join(projectDir, "src", "OutputFormatter");
    fs.mkdirSync(outputFormatterDir, { recursive: true });
    const formatterFile = path.join(outputFormatterDir, "Formatter.php");
    fs.writeFileSync(formatterFile, "<?php // must survive\n");

    expect(() => resolveSafeOutputDir(".", projectDir, tmp, runnerTemp)).toThrow(/unsafe output-path/);
    const nestedWs = path.join(tmp, "parent", "ws");
    fs.mkdirSync(nestedWs, { recursive: true });
    expect(() => resolveSafeOutputDir("..", null, nestedWs, tmp)).toThrow(/unsafe output-path/);
    const dotDotWs = path.join(tmp, "parent", "..checkout");
    fs.mkdirSync(dotDotWs, { recursive: true });
    expect(() => resolveSafeOutputDir("..", null, dotDotWs, tmp)).toThrow(/unsafe output-path/);
    expect(() => resolveSafeOutputDir(projectDir, projectDir, tmp, runnerTemp)).toThrow(/unsafe output-path/);
    expect(() => resolveSafeOutputDir(path.dirname(projectDir), projectDir, tmp, runnerTemp)).toThrow(/unsafe output-path/);
    expect(() => resolveSafeOutputDir(testsDir, projectDir, tmp, runnerTemp)).toThrow(/non-output directory/);
    expect(() => resolveSafeOutputDir(outputFormatterDir, projectDir, tmp, runnerTemp)).toThrow(/non-output directory/);
    await expect(runQuiet({ INPUT_OUTPUT_PATH: outputFormatterDir })).rejects.toThrow(/non-output directory/);
    expect(() => resolveSafeOutputDir("/tmp/outside-everything", projectDir, tmp, runnerTemp)).toThrow(/non-output directory|outside workspace/);
    const linkDir = path.join(projectDir, "linked-tests");
    fs.symlinkSync("/tmp", linkDir);
    expect(() => resolveSafeOutputDir(path.join(linkDir, "_output"), projectDir, tmp, runnerTemp)).toThrow(/symlinked/);
    expect(fs.existsSync(keepFile)).toBe(true);
    expect(fs.existsSync(formatterFile)).toBe(true);
  });

  test("enforces dedicated output-dir check even when workspace lives inside RUNNER_TEMP (overlapping roots)", async () => {
    const srcDir = path.join(projectDir, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    const appFile = path.join(srcDir, "app.php");
    fs.writeFileSync(appFile, "<?php // keep me\n");

    // tmp is an ancestor of projectDir, simulating RUNNER_TEMP unset (falling back to /tmp)
    expect(() => resolveSafeOutputDir(srcDir, projectDir, tmp, tmp)).toThrow(/non-output directory/);
    await expect(runQuiet({ RUNNER_TEMP: tmp, INPUT_OUTPUT_PATH: srcDir })).rejects.toThrow(/non-output directory/);
    expect(fs.existsSync(appFile)).toBe(true);
    // Outermost trusted ancestor (tmp) is returned as validation root for both explicit and default output-path
    const explicitTarget = resolveSafeOutputDir(outputDir, projectDir, tmp, tmp);
    const defaultTarget = resolveSafeOutputDir("", projectDir, tmp, tmp);
    expect(explicitTarget.root).toBe(fs.realpathSync(tmp));
    expect(defaultTarget.root).toBe(fs.realpathSync(tmp));
    expect(defaultTarget.dir).toBe(explicitTarget.dir);
  });

  test("preserves baseline DB snapshot outside wp-content even if a suite deletes wp-content/*.sql", async () => {
    const { result: res } = await runQuiet({ WIPE_WP_CONTENT_SQL: "1" });
    expect(res.exitCode).toBe(0);
    expect(res.results.map((r) => r.status)).toEqual(["PASS", "PASS", "PASS"]);
    expect(fs.readdirSync(wpContent).filter((f) => f.endsWith(".sql"))).toEqual([]);
  });

  test("fail-fast still skips remaining suites when failure artifact directory cannot be written", async () => {
    const { result: res, logs } = await runQuiet({
      FAIL_SUITE: "integration",
      INPUT_FAIL_FAST: "true",
      LOCK_FAILURE_DIR: "1",
    });
    expect(res.exitCode).toBe(2);
    expect(logs).toContain("Failed to persist failure log for 'integration'");
    expect(res.results.map((r) => [r.suite, r.status])).toEqual([
      ["integration", "FAIL"],
      ["wpunit", "SKIPPED"],
      ["snapshot", "SKIPPED"],
    ]);
  });

  test("suite named failures does not collide with failureDir", async () => {
    const { result: res } = await runQuiet({ INPUT_SUITES: "failures" });
    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(path.join(res.junitDir, "failures", "report.xml"))).toBe(true);
    expect(fs.existsSync(path.join(res.failureDir, "report.xml"))).toBe(false);
  });

  test("warns when a passing suite writes no XML report", async () => {
    const { result: res, logs } = await runQuiet({ INPUT_SUITES: "wpunit", NO_XML_REPORT: "1" });
    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(path.join(res.junitDir, "wpunit", "report.xml"))).toBe(false);
    expect(logs).toContain("::warning::Suite 'wpunit' passed without writing report.xml.");
  });

  test("stages custom --xml=custom.xml report per suite and removes workspace copy between suites", async () => {
    const { result: res } = await runQuiet({
      INPUT_SUITES: "integration,wpunit",
      INPUT_SUITE_ARGS: "--xml=custom.xml",
    });
    expect(res.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(res.junitDir, "integration", "report.xml"), "utf8")).toContain('name="integration"');
    expect(fs.readFileSync(path.join(res.junitDir, "wpunit", "report.xml"), "utf8")).toContain('name="wpunit"');
    expect(fs.existsSync(path.join(outputDir, "custom.xml"))).toBe(false);
    await expect(runQuiet({ INPUT_SUITE_ARGS: "--xml=../escape.xml" })).rejects.toThrow(/Invalid --xml filename/);
  });

  test("fails when target switch cannot be verified by second slic using", async () => {
    await expect(runQuiet({ INITIAL_TARGET: "other", FAIL_SECOND_USING: "1" })).rejects.toThrow(/slic using failed after selecting/);
  });

  test("fails clearly when slic cannot resolve project path and no output-path is supplied", async () => {
    await expect(runQuiet({ NO_PROJECT_PATH: "1", SLIC_TOOLBOX_TARGET: "site" })).rejects.toThrow(/did not report the project path/);
  });

  test("ignores interleaved stderr diagnostics when parsing slic using stdout", async () => {
    const { result: res } = await runQuiet({ INPUT_SUITES: "wpunit", INTERLEAVED_STDERR: "1" });
    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(path.join(res.junitDir, "wpunit", "report.xml"))).toBe(true);
  });

  test("rejects ambiguous fallback target when multiple directories match", async () => {
    fs.mkdirSync(path.join(slicDir, "_themes", "sample"), { recursive: true });
    fs.mkdirSync(path.join(wpContent, "themes", "sample"), { recursive: true });
    await expect(runQuiet({ NO_PROJECT_PATH: "1", SLIC_TOOLBOX_TARGET: "sample" })).rejects.toThrow(
      /Ambiguous slic target 'sample'/,
    );
  });

  test("allocates distinct directories across repeated invocations in the same job", async () => {
    const first = (await runQuiet({ INPUT_SUITES: "wpunit" })).result;
    const second = (await runQuiet({ INPUT_SUITES: "wpunit" })).result;
    expect(first.junitDir).not.toBe(second.junitDir);
    expect(first.artifactName).not.toBe(second.artifactName);
  });

  test("refuses symlinked report.xml in stageJunitReport", () => {
    fs.symlinkSync("/etc/hosts", path.join(outputDir, "report.xml"));
    expect(() => stageJunitReport(outputDir, path.join(runnerTemp, "junit"), "wpunit")).toThrow(
      /Refusing to stage non-regular report\.xml/,
    );
  });

  test("fails cleanly when SLIC_BIN is missing", async () => {
    await expect(runQuiet({ SLIC_BIN: "" })).rejects.toThrow(/SLIC_BIN is not set/);
  });

  test("fails cleanly when target is missing", async () => {
    await expect(runQuiet({ SLIC_TOOLBOX_TARGET: "", INPUT_TARGET: "" })).rejects.toThrow(/No slic target/);
  });

  test("skips DB snapshot overhead when running a single suite", async () => {
    const { result: res } = await runQuiet({ INPUT_SUITES: "wpunit" });
    expect(res.exitCode).toBe(0);
    const calls = fs.readFileSync(callsLog, "utf8");
    expect(calls).not.toContain("wp db export");
    expect(calls).not.toContain("wp db reset");
  });
});
