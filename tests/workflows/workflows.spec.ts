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

function extractStepBlock(yaml: string, stepName: string, key: "run" | "script"): string {
  const lines = yaml.split("\n");
  const idx = lines.findIndex((l) => l.includes(`- name: ${stepName}`));
  if (idx === -1) throw new Error(`Step '${stepName}' not found`);
  const keyRe = new RegExp(`^\\s+${key}: \\|`);
  let blockIdx = -1;
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^\s+- name:/.test(lines[i])) break;
    if (keyRe.test(lines[i])) {
      blockIdx = i;
      break;
    }
  }
  if (blockIdx === -1) throw new Error(`${key}: | block not found for '${stepName}'`);
  const indentMatch = /^(\s+)/.exec(lines[blockIdx + 1]);
  const indent = indentMatch ? indentMatch[1].length : 10;
  const body: string[] = [];
  for (let i = blockIdx + 1; i < lines.length; i++) {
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

function extractStepIf(yaml: string, stepName: string): string | null {
  const lines = yaml.split("\n");
  const idx = lines.findIndex((l) => l.includes(`- name: ${stepName}`));
  if (idx === -1) throw new Error(`Step '${stepName}' not found`);
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^\s+- name:/.test(lines[i])) break;
    const match = /^\s+if:\s*(.+)$/.exec(lines[i]);
    if (match) return match[1].trim();
  }
  return null;
}

function extractJobIf(yaml: string, jobName: string): string {
  const lines = yaml.split("\n");
  const idx = lines.findIndex((l) => new RegExp(`^  ${jobName}:$`).test(l));
  if (idx === -1) throw new Error(`Job '${jobName}' not found`);
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^  \S/.test(lines[i])) break;
    if (/^    if: >-$/.test(lines[i])) {
      const expr: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith("      ")) break;
        expr.push(lines[j].trim());
      }
      return expr.join(" ");
    }
    const single = /^    if:\s*(.+)$/.exec(lines[i]);
    if (single) return single[1].trim();
  }
  throw new Error(`Job '${jobName}' has no if condition`);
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

function runBash(
  script: string,
  env: Record<string, string>,
  cwd?: string,
): { code: number; stdout: string; stderr: string; outputs: Record<string, string> } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-plan-"));
  const ghOut = path.join(tmp, "github-output");
  fs.writeFileSync(ghOut, "");
  try {
    const proc = Bun.spawnSync(["bash", "-c", script], {
      cwd,
      env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: ghOut, GIT_CONFIG_GLOBAL: "/dev/null", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const outputs: Record<string, string> = {};
    for (const line of fs.readFileSync(ghOut, "utf8").split("\n")) {
      const eq = line.indexOf("=");
      if (eq !== -1) outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return {
      code: proc.exitCode ?? 1,
      stdout: new TextDecoder().decode(proc.stdout),
      stderr: new TextDecoder().decode(proc.stderr),
      outputs,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runBashOutputs(script: string, env: Record<string, string>, cwd?: string): Record<string, string> {
  const res = runBash(script, env, cwd);
  if (res.code !== 0) {
    throw new Error(`script failed (${res.code}): ${res.stdout}\n${res.stderr}`);
  }
  return res.outputs;
}

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function evalGithubExpr(expr: string, ctx: {
  github: {
    event_name: string;
    repository: string;
    event: {
      action?: string;
      review?: { state?: string; user?: { type?: string }; author_association?: string };
      pull_request?: { number?: string | number; head?: { repo?: { full_name?: string } } };
    };
  };
  steps?: Record<string, { outcome?: string; outputs?: Record<string, string> }>;
  env?: Record<string, string>;
  inputs?: Record<string, string>;
}): boolean {
  const jsExpr = expr.replace(/\.([A-Za-z_][A-Za-z0-9_-]*-[A-Za-z0-9_-]*)/g, '["$1"]');
  const fn = new Function(
    "github",
    "steps",
    "env",
    "inputs",
    "fromJSON",
    "contains",
    `return Boolean(${jsExpr});`,
  );
  return fn(
    ctx.github,
    ctx.steps ?? {},
    ctx.env ?? {},
    ctx.inputs ?? {},
    (s: string) => JSON.parse(s),
    (arr: unknown[], item: unknown) => Array.isArray(arr) && arr.includes(item),
  );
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

  test("code-extra-validations plan script handles PR to main, base/* PR to release, No Changelog Needed, workflow_dispatch, and fails on invalid JSON", () => {
    const yaml = readFile(WORKFLOWS, "code-extra-validations.yml");
    const planScript = extractStepBlock(yaml, "Resolve which validations run", "run");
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

    const badJson = runBash(planScript, {
      ...baseEnv,
      EVENT_NAME: "pull_request",
      HEAD_REF: "feat/x",
      BASE_REF: "main",
      CURRENT_REF: "refs/pull/4/merge",
      GROUPS_JSON: "{broken",
    });
    expect(badJson.code).not.toBe(0);
    expect(badJson.stdout).toContain("Invalid or incomplete changed-files groups JSON");

    const missingKey = runBash(planScript, {
      ...baseEnv,
      EVENT_NAME: "pull_request",
      HEAD_REF: "feat/x",
      BASE_REF: "main",
      CURRENT_REF: "refs/pull/4/merge",
      GROUPS_JSON: JSON.stringify({ views: true }),
    });
    expect(missingKey.code).not.toBe(0);
  });

  test("code-standards plan scripts skip PHP setup for security-only and fail loudly on invalid groups JSON", () => {
    const yaml = readFile(WORKFLOWS, "code-standards.yml");
    const phpPlan = extractStepBlock(yaml, "Plan PHP standard steps", "run");
    const fePlan = extractStepBlock(yaml, "Plan frontend and docs steps", "run");

    const out = runBashOutputs(phpPlan, {
      EVENT_NAME: "pull_request",
      GROUPS_JSON: JSON.stringify({ php: true, "hardcoded-labels": false }),
      PHPCS_CMD: "",
      PHPCS_CI_CMD: "composer phpcs-ci",
      SECURITY_CMD: "sec.sh",
      LABELS_CMD: "",
    });
    expect(out["run-any"]).toBe("true");
    expect(out["needs-php"]).toBe("false");
    expect(out["security"]).toBe("true");
    expect(out["fetch-depth"]).toBe("1");

    const prPhpcs = runBashOutputs(phpPlan, {
      EVENT_NAME: "pull_request",
      GROUPS_JSON: JSON.stringify({ php: true, "hardcoded-labels": false }),
      PHPCS_CMD: "composer phpcs",
      PHPCS_CI_CMD: "composer phpcs-ci",
      SECURITY_CMD: "",
      LABELS_CMD: "",
    });
    expect(prPhpcs["phpcs"]).toBe("true");
    expect(prPhpcs["fetch-depth"]).toBe("0");

    const pushPhpcs = runBashOutputs(phpPlan, {
      EVENT_NAME: "push",
      GROUPS_JSON: JSON.stringify({ php: true, "hardcoded-labels": false }),
      PHPCS_CMD: "composer phpcs",
      PHPCS_CI_CMD: "composer phpcs-ci",
      SECURITY_CMD: "",
      LABELS_CMD: "",
    });
    expect(pushPhpcs["fetch-depth"]).toBe("1");

    expect(
      runBash(phpPlan, {
        EVENT_NAME: "pull_request",
        GROUPS_JSON: "{}",
        PHPCS_CMD: "phpcs",
        PHPCS_CI_CMD: "",
        SECURITY_CMD: "",
        LABELS_CMD: "",
      }).code,
    ).not.toBe(0);

    expect(
      runBash(fePlan, {
        GROUPS_JSON: "not-json",
        CSPELL_CMD: "cspell",
        MD_CMD: "",
        TS_CMD: "",
        FE_CMD: "",
      }).code,
    ).not.toBe(0);
  });

  test("moving origin/main does not satisfy changelog.txt check or pollute changed-file spell check", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-moving-base-"));
    try {
      const originDir = path.join(tmp, "origin.git");
      const workDir = path.join(tmp, "work");
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(originDir);
      git(originDir, ["init", "--bare", "-b", "main"]);

      git(tmp, ["clone", originDir, workDir]);
      fs.writeFileSync(path.join(workDir, "changelog.txt"), "1.0.0\n");
      fs.writeFileSync(path.join(workDir, "app.php"), "<?php echo 1;\n");
      fs.mkdirSync(path.join(workDir, "changelog"));
      fs.writeFileSync(path.join(workDir, "changelog", ".gitkeep"), "");
      git(workDir, ["add", "."]);
      git(workDir, ["commit", "-m", "init"]);
      git(workDir, ["push", "-u", "origin", "main"]);
      const baseSha = git(workDir, ["rev-parse", "HEAD"]);

      // PR branch modifies only app.php (NOT changelog.txt)
      git(workDir, ["checkout", "-b", "pr-branch"]);
      fs.writeFileSync(path.join(workDir, "app.php"), "<?php echo 2;\n");
      git(workDir, ["add", "app.php"]);
      git(workDir, ["commit", "-m", "pr change"]);

      // Another PR merges to origin/main modifying changelog.txt and adding unrelated.md
      git(tmp, ["clone", originDir, otherDir]);
      fs.writeFileSync(path.join(otherDir, "changelog.txt"), "1.0.1\n1.0.0\n");
      fs.writeFileSync(path.join(otherDir, "unrelated.md"), "other pr doc\n");
      git(otherDir, ["add", "."]);
      git(otherDir, ["commit", "-m", "other pr on main"]);
      git(otherDir, ["push", "origin", "main"]);

      // 1. Validate changelog against pinned BASE_SHA must FAIL (even though origin/main touched changelog.txt)
      const extraYaml = readFile(WORKFLOWS, "code-extra-validations.yml");
      const validateChangelog = extractStepBlock(extraYaml, "Validate changelog", "run");
      const changelogRes = runBash(
        validateChangelog,
        {
          EVENT_NAME: "pull_request",
          BASE_REF: "main",
          BASE_SHA: baseSha,
          CURRENT_REF: "refs/pull/9/merge",
          IS_MAIN_TARGET: "true",
          FETCH_DEPTH: "1",
          CMD: "unused",
          GH_TOKEN: "tok",
          SERVER_URL: "https://github.com",
        },
        workDir,
      );
      expect(changelogRes.code).toBe(1);
      expect(changelogRes.stdout).toContain("changelog.txt should have changes");

      // 2. Spell check on PR changed files must pass ONLY app.php, NOT unrelated.md from moved origin/main
      const csYaml = readFile(WORKFLOWS, "code-standards.yml");
      const spellScript = extractStepBlock(csYaml, "Run spell check", "run");
      const seenFilesPath = path.join(tmp, "seen-files.txt");
      const spellRes = runBash(
        spellScript,
        {
          EVENT_NAME: "pull_request",
          BASE_REF: "main",
          BASE_SHA: baseSha,
          FULL_CMD: "echo FULL",
          CHANGED_CMD: `printf '%s\\n' > ${JSON.stringify(seenFilesPath)}`,
          GH_TOKEN: "tok",
          SERVER_URL: "https://github.com",
        },
        workDir,
      );
      expect(spellRes.code).toBe(0);
      const checkedFiles = fs.readFileSync(seenFilesPath, "utf8").trim().split("\n").filter(Boolean);
      expect(checkedFiles).toEqual(["app.php"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("generate-zip enforces job and step authorization gates for reviewers, bots, forks, and moved PR heads", async () => {
    const workflow = readFile(WORKFLOWS, "generate-zip.yml");
    const template = readFile(TEMPLATES, "generate-zip.yml");

    // 1. Evaluate job-level `if` gate for bots, forks, comment-only reviews, and same-repo approvals
    const zipJobIf = extractJobIf(workflow, "zip");
    const baseReviewCtx = {
      github: {
        event_name: "pull_request_review",
        repository: "stellarwp/demo",
        event: {
          action: "submitted",
          review: { state: "approved", user: { type: "User" }, author_association: "MEMBER" },
          pull_request: { number: 42, head: { repo: { full_name: "stellarwp/demo" } } },
        },
      },
    };
    expect(evalGithubExpr(zipJobIf, baseReviewCtx)).toBe(true);
    expect(
      evalGithubExpr(zipJobIf, {
        github: {
          ...baseReviewCtx.github,
          event: { ...baseReviewCtx.github.event, review: { ...baseReviewCtx.github.event.review, user: { type: "Bot" } } },
        },
      }),
    ).toBe(false);
    expect(
      evalGithubExpr(zipJobIf, {
        github: {
          ...baseReviewCtx.github,
          event: {
            ...baseReviewCtx.github.event,
            pull_request: { number: 42, head: { repo: { full_name: "attacker/demo" } } },
          },
        },
      }),
    ).toBe(false);
    expect(
      evalGithubExpr(zipJobIf, {
        github: {
          ...baseReviewCtx.github,
          event: { ...baseReviewCtx.github.event, review: { ...baseReviewCtx.github.event.review, state: "commented" } },
        },
      }),
    ).toBe(false);

    // 2. Execute extracted collaborator permission check script for read-only vs write/maintain/admin
    const authScript = extractStepBlock(workflow, "Verify reviewer has write permission", "script");
    const runAuth = async (permission: string) => {
      const outputs: Record<string, string> = {};
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      await new AsyncFunction("github", "context", "core", authScript)(
        {
          rest: {
            repos: {
              getCollaboratorPermissionLevel: async () => ({ data: { permission } }),
            },
          },
        },
        { repo: { owner: "stellarwp", repo: "demo" }, payload: { review: { user: { login: "alice" } } } },
        {
          setOutput: (k: string, v: string) => {
            outputs[k] = v;
          },
          notice: () => {},
        },
      );
      return outputs.authorized;
    };
    expect(await runAuth("read")).toBe("false");
    expect(await runAuth("triage")).toBe("false");
    expect(await runAuth("write")).toBe("true");
    expect(await runAuth("maintain")).toBe("true");
    expect(await runAuth("admin")).toBe("true");

    // 3. Verify every privileged step is blocked when reviewer-auth returns authorized='false'
    const unauthorizedSteps = {
      "reviewer-auth": { outcome: "success", outputs: { authorized: "false" } },
      build: { outcome: "skipped", outputs: {} },
      "head-check": { outcome: "skipped", outputs: {} },
      "node-check": { outcome: "skipped", outputs: {} },
    };
    const fullEnv = { S3_CONFIGURED: "true", SLACK_CONFIGURED: "true", NPM_AUTH_CONFIGURED: "true" };
    const fullInputs = { "slack-webhook-url": "https://example.com", "slack-channel": "C1", "slack-thread": "T1" };

    for (const stepName of [
      "Check out target ref",
      "Configure temporary npmrc for GitHub Packages",
      "Build and package zip",
      "Upload zip artifact",
      "Upload zip to S3",
      "Post zip link on pull request",
      "Notify Slack",
    ]) {
      const stepIf = extractStepIf(workflow, stepName);
      expect(stepIf).not.toBeNull();
      expect(
        evalGithubExpr(stepIf!, {
          github: baseReviewCtx.github,
          steps: unauthorizedSteps,
          env: fullEnv,
          inputs: fullInputs,
        }),
      ).toBe(false);
    }

    // 4. Execute Post zip link and Mark outdated scripts: verify bot-only ownership and both race orderings
    const postScript = extractStepBlock(workflow, "Post zip link on pull request", "script");
    const invalidateScript = extractStepBlock(workflow, "Mark existing bot-owned zip comment as outdated", "script");
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

    async function runCommentScript(
      script: string,
      opts: {
        env: Record<string, string>;
        liveHeadSha: string;
        comments: Array<{ id: number; user: { login: string }; body: string }>;
        viewerLogin?: string;
        graphqlViewerLogin?: string;
      },
    ) {
      const created: Array<{ body: string }> = [];
      const updated: Array<{ comment_id: number; body: string }> = [];
      const savedEnv: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(opts.env)) {
        savedEnv[k] = process.env[k];
        process.env[k] = v;
      }
      try {
        await new AsyncFunction("github", "context", "core", script)(
          {
            paginate: async () => opts.comments,
            graphql: async () => {
              if (!opts.graphqlViewerLogin) throw new Error("graphql forbidden");
              return { viewer: { login: opts.graphqlViewerLogin } };
            },
            rest: {
              users: {
                getAuthenticated: async () => {
                  if (!opts.viewerLogin) throw new Error("403");
                  return { data: { login: opts.viewerLogin } };
                },
              },
              pulls: { get: async () => ({ data: { head: { sha: opts.liveHeadSha } } }) },
              issues: {
                listComments: () => {},
                createComment: async ({ body }: { body: string }) => {
                  created.push({ body });
                },
                updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => {
                  updated.push({ comment_id, body });
                },
              },
            },
          },
          { repo: { owner: "stellarwp", repo: "demo" }, payload: { pull_request: { number: 42 } } },
          { info: () => {}, notice: () => {} },
        );
      } finally {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
      return { created, updated };
    }

    const postEnv = {
      BUILT_SHA: "aaa1111",
      COMMENT_MARKER: "<!-- zip-link -->",
      COMMENT_AUTHOR: "",
      USING_CUSTOM_TOKEN: "true",
      DOWNLOAD_URL_BASE: "https://cdn.example.com/",
      ZIP_NAME: "demo.1.0.0-dev",
      PRODUCTION: "no",
    };

    // Custom GitHub App installation token (403 on GET /user, GraphQL returns packager[bot]) updates its own comment
    const appTokenRes = await runCommentScript(invalidateScript, {
      env: {
        COMMENT_MARKER: "<!-- zip-link -->",
        COMMENT_AUTHOR: "",
        USING_CUSTOM_TOKEN: "true",
        HEAD_REF: "feat/x",
        REPO_NAME: "demo",
      },
      liveHeadSha: "bbb2222",
      graphqlViewerLogin: "packager[bot]",
      comments: [
        { id: 50, user: { login: "packager[bot]" }, body: "<!-- zip-link -->\n<!-- zip-sha:aaa1111 -->\nlink" },
      ],
    });
    expect(appTokenRes.updated.length).toBe(1);
    expect(appTokenRes.updated[0].comment_id).toBe(50);

    // Explicit comment-author override matches case-insensitively in both post and invalidate scripts
    const casePostRes = await runCommentScript(postScript, {
      env: { ...postEnv, COMMENT_AUTHOR: "stellar-bot" },
      liveHeadSha: "aaa1111",
      comments: [{ id: 51, user: { login: "Stellar-Bot" }, body: "<!-- zip-link -->\nold" }],
    });
    expect(casePostRes.created).toEqual([]);
    expect(casePostRes.updated.length).toBe(1);
    expect(casePostRes.updated[0].comment_id).toBe(51);

    const caseInvRes = await runCommentScript(invalidateScript, {
      env: {
        COMMENT_MARKER: "<!-- zip-link -->",
        COMMENT_AUTHOR: "stellar-bot",
        USING_CUSTOM_TOKEN: "true",
        HEAD_REF: "feat/x",
        REPO_NAME: "demo",
      },
      liveHeadSha: "bbb2222",
      comments: [{ id: 51, user: { login: "Stellar-Bot" }, body: "<!-- zip-link -->\n<!-- zip-sha:aaa1111 -->\nlink" }],
    });
    expect(caseInvRes.updated.length).toBe(1);
    expect(caseInvRes.updated[0].comment_id).toBe(51);

    // Custom token whose author cannot be resolved fails clearly instead of assuming github-actions[bot]
    await expect(
      runCommentScript(postScript, {
        env: postEnv,
        liveHeadSha: "aaa1111",
        comments: [],
      }),
    ).rejects.toThrow(/Could not resolve comment author/);

    // Multiline comment-marker is rejected in both scripts
    await expect(
      runCommentScript(postScript, {
        env: { ...postEnv, COMMENT_MARKER: "<!-- a -->\n<!-- b -->" },
        liveHeadSha: "aaa1111",
        viewerLogin: "stellar-bot",
        comments: [],
      }),
    ).rejects.toThrow(/single non-empty line/);
    await expect(
      runCommentScript(invalidateScript, {
        env: { COMMENT_MARKER: "<!-- a -->\n<!-- b -->", COMMENT_AUTHOR: "", USING_CUSTOM_TOKEN: "false", HEAD_REF: "x", REPO_NAME: "demo" },
        liveHeadSha: "aaa1111",
        viewerLogin: "stellar-bot",
        comments: [],
      }),
    ).rejects.toThrow(/single non-empty line/);

    // Outsider spoofed comment with the same marker MUST be ignored; bot creates its own comment
    const spoofRes = await runCommentScript(postScript, {
      env: postEnv,
      liveHeadSha: "aaa1111",
      viewerLogin: "stellar-bot",
      comments: [{ id: 99, user: { login: "outsider" }, body: "<!-- zip-link -->\nevil link" }],
    });
    expect(spoofRes.updated).toEqual([]);
    expect(spoofRes.created.length).toBe(1);
    expect(spoofRes.created[0].body).toContain("<!-- zip-sha:aaa1111 -->");

    // Ordering A: PR head moved before build posts -> build skips posting stale link
    const stalePostRes = await runCommentScript(postScript, {
      env: postEnv,
      liveHeadSha: "bbb2222",
      viewerLogin: "stellar-bot",
      comments: [],
    });
    expect(stalePostRes.created).toEqual([]);
    expect(stalePostRes.updated).toEqual([]);

    // Ordering B: Delayed invalidation arrives after bot already posted link for liveHeadSha -> preserves valid link
    const delayedInvRes = await runCommentScript(invalidateScript, {
      env: { COMMENT_MARKER: "<!-- zip-link -->", HEAD_REF: "feat/x", REPO_NAME: "demo" },
      liveHeadSha: "aaa1111",
      viewerLogin: "stellar-bot",
      comments: [
        { id: 99, user: { login: "outsider" }, body: "<!-- zip-link -->\nevil" },
        { id: 100, user: { login: "stellar-bot" }, body: "<!-- zip-link -->\n<!-- zip-sha:aaa1111 -->\nlink" },
      ],
    });
    expect(delayedInvRes.updated).toEqual([]);

    // Invalidation when head actually moved past bot's built SHA updates ONLY the bot's comment
    const realInvRes = await runCommentScript(invalidateScript, {
      env: { COMMENT_MARKER: "<!-- zip-link -->", HEAD_REF: "feat/x", REPO_NAME: "demo" },
      liveHeadSha: "bbb2222",
      viewerLogin: "stellar-bot",
      comments: [
        { id: 99, user: { login: "outsider" }, body: "<!-- zip-link -->\nevil" },
        { id: 100, user: { login: "stellar-bot" }, body: "<!-- zip-link -->\n<!-- zip-sha:aaa1111 -->\nlink" },
      ],
    });
    expect(realInvRes.updated.length).toBe(1);
    expect(realInvRes.updated[0].comment_id).toBe(100);
    expect(realInvRes.updated[0].body).toContain("outdated");

    // 5. Verify pinned setup actions, HTTPS Slack enforcement, and serialized per-PR queue concurrency
    expect(workflow).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6");
    expect(workflow).toContain("shivammathur/setup-php@eb7c497e18156a6bbabfef1d3a82760b9eda3962");
    expect(workflow).toContain("curl -q -fsS --proto '=https' --proto-redir '=https' -X POST");
    expect(template).toContain("generate-zip-pr-");
    expect(template).toContain("queue: max");
    expect(template).toContain("slack-webhook-url:");
  });

  test("php-tests matches Codeception suite configs, rejects plugin collisions, and fingerprints install config in cache key", async () => {
    const workflow = readFile(WORKFLOWS, "php-tests.yml");
    expect(workflow.indexOf("$/" + ".github/actions/download-plugins")).toBeGreaterThan(
      workflow.indexOf("shivammathur/setup-php@v2"),
    );
    expect(workflow).toContain("uses: $/.github/actions/cleanup-slic");

    // 0. Default changed-files globs match Codeception suite configuration files
    const { decide } = require("../../.github/actions/changed-files/changes.js");
    const defaultGlobsMatch = /changed-files:[\s\S]*?default: \|\n((?:          .+\n)+)/.exec(workflow);
    expect(defaultGlobsMatch).not.toBeNull();
    const globs = defaultGlobsMatch![1]
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (const suiteFile of [
      "tests/integration.suite.yml",
      "tests/wpunit.suite.yml",
      "tests/wpunit.suite.yml.dist",
      "tests/wpunit.suite.dist.yml",
    ]) {
      const res = await decide({
        eventName: "pull_request",
        globs,
        changedCount: 1,
        caller: ".github/workflows/php-tests.yml",
        listFiles: async () => [suiteFile],
      });
      expect(res.changed).toBe(true);
    }

    // 1. Validate plugin dependency collision check
    const validatePlugins = extractStepBlock(workflow, "Validate plugin dependencies against target checkout", "run");
    expect(
      runBash(validatePlugins, {
        TARGET_DIR: "my-plugin",
        PLUGINS_GLOBAL: "owner/my-plugin",
        PLUGINS_BIN: "",
      }).code,
    ).toBe(1);
    expect(
      runBash(validatePlugins, {
        TARGET_DIR: "my-plugin",
        PLUGINS_GLOBAL: "",
        PLUGINS_BIN: "my-plugin",
      }).code,
    ).toBe(1);
    expect(
      runBash(validatePlugins, {
        TARGET_DIR: "my-plugin",
        PLUGINS_GLOBAL: "woocommerce\nowner/helper-plugin",
        PLUGINS_BIN: "",
      }).code,
    ).toBe(0);

    // 2. Verify cache fingerprint changes when composer-install-args or post-install-command changes
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-cache-hash-"));
    try {
      const targetDir = path.join(tmp, "my-plugin");
      fs.mkdirSync(targetDir);
      git(targetDir, ["init", "-b", "main"]);
      fs.writeFileSync(path.join(targetDir, "composer.json"), '{"name":"a/b"}\n');
      fs.writeFileSync(path.join(targetDir, "composer.lock"), "{}\n");
      git(targetDir, ["add", "."]);
      git(targetDir, ["commit", "-m", "init"]);

      const hashScript = extractStepBlock(workflow, "Hash Composer files and resolve cache paths", "run");
      const h1 = runBashOutputs(
        hashScript,
        {
          TARGET_DIR: "my-plugin",
          HASH_FILES: "composer.json composer.lock",
          CACHE_PATHS: "vendor",
          INSTALL_ARGS: "--no-interaction",
          POST_INSTALL_COMMAND: "",
        },
        tmp,
      ).hash;
      const h2 = runBashOutputs(
        hashScript,
        {
          TARGET_DIR: "my-plugin",
          HASH_FILES: "composer.json composer.lock",
          CACHE_PATHS: "vendor",
          INSTALL_ARGS: "--no-interaction --no-dev",
          POST_INSTALL_COMMAND: "",
        },
        tmp,
      ).hash;
      const h3 = runBashOutputs(
        hashScript,
        {
          TARGET_DIR: "my-plugin",
          HASH_FILES: "composer.json composer.lock",
          CACHE_PATHS: "vendor",
          INSTALL_ARGS: "--no-interaction",
          POST_INSTALL_COMMAND: "composer strauss",
        },
        tmp,
      ).hash;
      expect(h1).not.toBe(h2);
      expect(h1).not.toBe(h3);
      expect(h2).not.toBe(h3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("php-compatibility fingerprints post-install-command, runs sequential versions, propagates failure, and gates platform check", () => {
    const workflow = readFile(WORKFLOWS, "php-compatibility.yml");

    // 1. Cache fingerprint changes when POST_INSTALL_COMMAND changes
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-compat-"));
    try {
      git(tmp, ["init", "-b", "main"]);
      fs.writeFileSync(path.join(tmp, "composer.json"), '{"name":"a/b"}\n');
      fs.writeFileSync(path.join(tmp, "composer.lock"), "{}\n");
      git(tmp, ["add", "."]);
      git(tmp, ["commit", "-m", "init"]);

      const hashScript = extractStepBlock(workflow, "Hash Composer files", "run");
      const h1 = runBashOutputs(hashScript, { POST_INSTALL_COMMAND: "" }, tmp).hash;
      const h2 = runBashOutputs(hashScript, { POST_INSTALL_COMMAND: "composer strauss" }, tmp).hash;
      expect(h1).not.toBe(h2);

      // 2. Sequential execution and {version} substitution across multiple versions
      const runChecks = extractStepBlock(workflow, "Run PHP compatibility checks", "run");
      const logPath = path.join(tmp, "versions.log");
      const ok = runBash(
        runChecks,
        {
          TARGET_VERSIONS: "7.4, 8.3",
          COMMAND_TEMPLATE: `echo "checked-{version}" >> ${JSON.stringify(logPath)}`,
        },
        tmp,
      );
      expect(ok.code).toBe(0);
      expect(fs.readFileSync(logPath, "utf8").trim().split("\n")).toEqual(["checked-7.4", "checked-8.3"]);

      // 3. Failure in first version stops execution and propagates non-zero exit
      const failLog = path.join(tmp, "fail-versions.log");
      const failed = runBash(
        runChecks,
        {
          TARGET_VERSIONS: "7.4,8.3",
          COMMAND_TEMPLATE: `echo "{version}" >> ${JSON.stringify(failLog)}; [ "{version}" != "7.4" ]`,
        },
        tmp,
      );
      expect(failed.code).toBe(1);
      expect(fs.readFileSync(failLog, "utf8").trim().split("\n")).toEqual(["7.4"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // 4. Optional check-min-php-platform step gate
    const minPhpIf = extractStepIf(workflow, "Check minimum PHP platform against composer.json")!;
    expect(
      evalGithubExpr(minPhpIf, {
        github: { event_name: "pull_request", repository: "stellarwp/demo", event: {} },
        steps: { changes: { outputs: { changed: "true" } } },
        inputs: { "check-min-php-platform": true as unknown as string },
      }),
    ).toBe(true);
    expect(
      evalGithubExpr(minPhpIf, {
        github: { event_name: "pull_request", repository: "stellarwp/demo", event: {} },
        steps: { changes: { outputs: { changed: "true" } } },
        inputs: { "check-min-php-platform": false as unknown as string },
      }),
    ).toBe(false);
  });
});
