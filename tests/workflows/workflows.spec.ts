import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(import.meta.dir, "..", "..");
const WORKFLOWS = path.join(REPO, ".github", "workflows");
const TEMPLATES = path.join(REPO, "templates", "workflows");

const PHASE1_WORKFLOWS = [
  "php-compatibility.yml",
  "code-extra-validations.yml",
  "code-standards.yml",
  "php-tests.yml",
  "generate-zip.yml",
];

function readFile(...segments: string[]): string {
  return fs.readFileSync(path.join(...segments), "utf8");
}

function extractStepRun(yaml: string, stepName: string): string {
  const lines = yaml.split("\n");
  const idx = lines.findIndex((l) => l.includes(`- name: ${stepName}`));
  if (idx === -1) throw new Error(`Step '${stepName}' not found`);
  let runIdx = -1;
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^\s+- name:/.test(lines[i])) break;
    if (/^\s+run: \|/.test(lines[i])) {
      runIdx = i;
      break;
    }
  }
  if (runIdx === -1) throw new Error(`run: | block not found for '${stepName}'`);
  const indentMatch = /^(\s+)/.exec(lines[runIdx + 1]);
  const indent = indentMatch ? indentMatch[1].length : 10;
  const body: string[] = [];
  for (let i = runIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    const lead = /^(\s*)/.exec(line)![1].length;
    if (lead < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

function extractWorkflowCallInputs(yaml: string): Set<string> {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => /^    inputs:$/.test(l));
  if (start === -1) return new Set();
  const out = new Set<string>();
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^    \S/.test(line) || /^\S/.test(line)) break;
    const match = /^      ([a-z0-9-]+):$/.exec(line);
    if (match) out.add(match[1]);
  }
  return out;
}

function extractTemplateWithKeys(yaml: string): string[] {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => /^    with:$/.test(l));
  if (start === -1) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^    \S/.test(line) || /^\S/.test(line)) break;
    const match = /^      ([a-z0-9-]+):/.exec(line);
    if (match) out.push(match[1]);
  }
  return out;
}

function runBashOutputs(script: string, env: Record<string, string>): Record<string, string> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-plan-"));
  const ghOut = path.join(tmp, "github-output");
  fs.writeFileSync(ghOut, "");
  try {
    const proc = Bun.spawnSync(["bash", "-c", script], {
      env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: ghOut, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(`plan script failed (${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`);
    }
    const outputs: Record<string, string> = {};
    for (const line of fs.readFileSync(ghOut, "utf8").split("\n")) {
      const eq = line.indexOf("=");
      if (eq !== -1) outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return outputs;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe("Phase 1 reusable workflows and templates", () => {
  test("every caller template wires only inputs declared by its target workflow and defaults to 2vcpu", () => {
    for (const file of PHASE1_WORKFLOWS) {
      const workflow = readFile(WORKFLOWS, file);
      const template = readFile(TEMPLATES, file);

      expect(workflow).toContain("workflow_call:");
      expect(workflow).toContain("default: blacksmith-2vcpu-ubuntu-2404");
      expect(workflow).not.toMatch(/^\s*(maybe-run-[a-z-]+|prepare-matrix|set_vars):/m);
      expect(workflow).not.toContain("sudo apt-get install");
      expect(workflow).not.toContain("action-s3-utility");
      expect(template).toContain(`uses: stellarwp/plugin-toolbox/.github/workflows/${file}@main`);

      const declared = extractWorkflowCallInputs(workflow);
      for (const passed of extractTemplateWithKeys(template)) {
        expect(declared.has(passed)).toBe(true);
      }
    }
  });

  test("code-extra-validations plan script handles PR to main, base/* PR to release, No Changelog Needed, and workflow_dispatch", () => {
    const yaml = readFile(WORKFLOWS, "code-extra-validations.yml");
    const planScript = extractStepRun(yaml, "Resolve which validations run");
    const baseEnv = {
      BASE_PREFIX: "base/",
      HAS_NO_CHANGELOG_LABEL: "false",
      VIEWS_CMD: "v.sh",
      SCRIPTS_CMD: "s.sh",
      PHP_PACKAGES_CMD: "p.sh",
      PHP_TESTS_CMD: "t.sh",
      CHANGELOG_VAL_CMD: "cv.sh",
      CHANGELOG_ENTRY_CMD: "ce.sh",
    };

    // 1. base/* PR into main: main-target rules apply, changelog-entry MUST NOT contradict changelog-validation
    const baseIntoMain = runBashOutputs(planScript, {
      ...baseEnv,
      EVENT_NAME: "pull_request",
      HEAD_REF: "base/1.2",
      BASE_REF: "main",
      CURRENT_REF: "refs/pull/1/merge",
      GROUPS_JSON: JSON.stringify({ views: false, scripts: false, "php-packages": false, "php-tests": false, "changelog-files": true }),
    });
    expect(baseIntoMain["is-main-target"]).toBe("true");
    expect(baseIntoMain["changelog-validation"]).toBe("true");
    expect(baseIntoMain["changelog-entry"]).toBe("false");
    expect(baseIntoMain["fetch-depth"]).toBe("1");

    // 2. base/* PR into release/1.2 touching PHP: both changelog checks run with fetch-depth 0
    const baseIntoRelease = runBashOutputs(planScript, {
      ...baseEnv,
      EVENT_NAME: "pull_request",
      HEAD_REF: "base/1.2",
      BASE_REF: "release/1.2",
      CURRENT_REF: "refs/pull/2/merge",
      GROUPS_JSON: JSON.stringify({ views: false, scripts: true, "php-packages": false, "php-tests": false, "changelog-files": true }),
    });
    expect(baseIntoRelease["is-main-target"]).toBe("false");
    expect(baseIntoRelease["scripts"]).toBe("true");
    expect(baseIntoRelease["changelog-validation"]).toBe("true");
    expect(baseIntoRelease["changelog-entry"]).toBe("true");
    expect(baseIntoRelease["fetch-depth"]).toBe("0");

    // 3. base/* PR with No Changelog Needed label: both changelog checks skipped
    const exempt = runBashOutputs(planScript, {
      ...baseEnv,
      EVENT_NAME: "pull_request",
      HEAD_REF: "base/1.2",
      BASE_REF: "release/1.2",
      CURRENT_REF: "refs/pull/3/merge",
      HAS_NO_CHANGELOG_LABEL: "true",
      GROUPS_JSON: JSON.stringify({ views: false, scripts: false, "php-packages": false, "php-tests": false, "changelog-files": true }),
    });
    expect(exempt["changelog-validation"]).toBe("false");
    expect(exempt["changelog-entry"]).toBe("false");
    expect(exempt["run-any"]).toBe("false");

    // 4. workflow_dispatch on feature branch: NOT treated as main merge, uses full history for non-main diff
    const dispatch = runBashOutputs(planScript, {
      ...baseEnv,
      EVENT_NAME: "workflow_dispatch",
      HEAD_REF: "",
      BASE_REF: "",
      CURRENT_REF: "refs/heads/feature/x",
      GROUPS_JSON: JSON.stringify({ views: true, scripts: true, "php-packages": true, "php-tests": true, "changelog-files": true }),
    });
    expect(dispatch["is-main-target"]).toBe("false");
    expect(dispatch["changelog-validation"]).toBe("true");
    expect(dispatch["fetch-depth"]).toBe("0");
  });

  test("code-standards php-standards plan skips PHP setup when only security check runs", () => {
    const yaml = readFile(WORKFLOWS, "code-standards.yml");
    const planScript = extractStepRun(yaml, "Plan PHP standard steps");
    const out = runBashOutputs(planScript, {
      GROUPS_JSON: JSON.stringify({ php: true, "hardcoded-labels": false }),
      PHPCS_CMD: "",
      SECURITY_CMD: "sec.sh",
      LABELS_CMD: "",
    });
    expect(out["run-any"]).toBe("true");
    expect(out["needs-php"]).toBe("false");
    expect(out["security"]).toBe("true");
  });

  test("generate-zip enforces collaborator permission API check, SHA pins, HTTPS Slack POST, and non-actionable review concurrency isolation", () => {
    const workflow = readFile(WORKFLOWS, "generate-zip.yml");
    const template = readFile(TEMPLATES, "generate-zip.yml");

    expect(workflow).toContain("getCollaboratorPermissionLevel");
    expect(workflow).toContain("['admin', 'maintain', 'write'].includes(data.permission)");
    expect(workflow).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6");
    expect(workflow).toContain("shivammathur/setup-php@eb7c497e18156a6bbabfef1d3a82760b9eda3962");
    expect(workflow).toContain("curl -q -fsS --proto '=https' --proto-redir '=https' -X POST");
    expect(workflow).toContain("fetch-depth: ${{ env.PRODUCTION == 'yes' && '0' || '1' }}");
    expect(template).toContain("slack-webhook-url:");
    expect(template).toContain("github.event.review.state == 'approved'");
  });

  test("php-tests sets up PHP before download-plugins and cleans up slic", () => {
    const workflow = readFile(WORKFLOWS, "php-tests.yml");
    expect(workflow.indexOf("$/" + ".github/actions/download-plugins")).toBeGreaterThan(
      workflow.indexOf("shivammathur/setup-php@v2"),
    );
    expect(workflow).toContain("uses: $/.github/actions/cleanup-slic");
  });
});
