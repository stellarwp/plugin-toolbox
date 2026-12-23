import { describe, expect, test } from "bun:test";
import fs from "node:fs";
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

describe("Phase 1 reusable workflows and templates", () => {
  test("every reusable workflow has a matching thin caller template and defaults to 2vcpu without gatekeeper jobs", () => {
    for (const file of PHASE1_WORKFLOWS) {
      const workflow = readFile(WORKFLOWS, file);
      const template = readFile(TEMPLATES, file);

      expect(workflow).toContain("workflow_call:");
      expect(workflow).toContain("default: blacksmith-2vcpu-ubuntu-2404");
      expect(workflow).not.toMatch(/^\s*(maybe-run-[a-z-]+|prepare-matrix|set_vars):/m);
      expect(workflow).not.toContain("sudo apt-get install");
      expect(workflow).not.toContain("action-s3-utility");

      expect(template).toContain(`uses: stellarwp/plugin-toolbox/.github/workflows/${file}@main`);
    }
  });

  test("private repo fetches authenticate explicitly when checkout disables persist-credentials", () => {
    for (const file of ["code-extra-validations.yml", "code-standards.yml"]) {
      const workflow = readFile(WORKFLOWS, file);
      expect(workflow).toContain("persist-credentials: false");
      expect(workflow).not.toMatch(/^\s+git fetch origin/m);
      expect(workflow).toContain('git -c "http.${SERVER_URL}/.extraheader=${auth_header}" fetch origin');
      expect(workflow).not.toContain('"$CMD \\"origin/$BASE_REF\\""');
    }
  });

  test("generate-zip enforces maintainer approval, same-repo head, commit SHA checkout, string fetch-depth, temp npmrc, POST Slack, and stale head guard", () => {
    const workflow = readFile(WORKFLOWS, "generate-zip.yml");
    expect(workflow).toContain("github.event.review.user.type != 'Bot'");
    expect(workflow).toContain('contains(fromJSON(\'["OWNER","MEMBER","COLLABORATOR"]\'), github.event.review.author_association)');
    expect(workflow).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(workflow).toContain("github.event.review.commit_id || github.event.pull_request.head.sha");
    expect(workflow).toContain("fetch-depth: ${{ env.PRODUCTION == 'yes' && '0' || '1' }}");
    expect(workflow).toContain("NPM_CONFIG_USERCONFIG=");
    expect(workflow).not.toContain("~/.npmrc");
    expect(workflow).toContain("curl -fsS -X POST");
    expect(workflow).not.toContain("curl -fsS -G");
    expect(workflow).toContain("steps.head-check.outputs.is-current == 'true'");
  });

  test("php-tests sets up PHP before download-plugins, caches configured paths, scopes acceptance exclusions, and cleans up slic", () => {
    const workflow = readFile(WORKFLOWS, "php-tests.yml");
    const setupPhpIdx = workflow.indexOf("shivammathur/setup-php@v2");
    const downloadIdx = workflow.indexOf("$/" + ".github/actions/download-plugins");
    expect(setupPhpIdx).toBeGreaterThan(-1);
    expect(downloadIdx).toBeGreaterThan(setupPhpIdx);
    expect(workflow).toContain("dependency-cache-paths:");
    expect(workflow).toContain("!tests/acceptance/*");
    expect(workflow).not.toContain("!tests/*acceptance*");
    expect(workflow).toContain("uses: $/.github/actions/cleanup-slic");
  });

  test("php-compatibility caches isolated tools directory and uses check-min-php-platform action", () => {
    const workflow = readFile(WORKFLOWS, "php-compatibility.yml");
    expect(workflow).toContain("phpcompat-tools/vendor");
    expect(workflow).not.toContain("composer global");
    expect(workflow).toContain("uses: $/.github/actions/check-min-php-platform");
    expect(workflow).toContain("</dev/null");
  });

  test("code-extra-validations avoids contradictory main-branch changelog entry checks", () => {
    const workflow = readFile(WORKFLOWS, "code-extra-validations.yml");
    expect(workflow).toContain('if [ "$EVENT_NAME" = "pull_request" ] && [ "$BASE_REF" != "main" ]');
    expect(workflow).toContain('if [ "$IS_MAIN_TARGET" = "true" ]; then');
  });
});
