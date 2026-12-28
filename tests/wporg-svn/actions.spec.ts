import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { MAX_ARCHIVE_BYTES } from "../../.github/actions/wporg-svn/lib/archive.ts";
import { ACTIONS } from "./support.ts";

const CREDENTIALS = { "wporg-username": "WPORG_USERNAME", "wporg-password": "WPORG_PASSWORD" };
const EXPECTED = { "expected-revision": "WPORG_EXPECTED_REVISION" };
const OPTIONAL = new Set(Object.keys(EXPECTED));

const ACTIONS_SPEC: Record<string, { inputs: Record<string, string>; outputs: Set<string> }> = {
  tag: {
    inputs: { "plugin-slug": "WPORG_SLUG", "zip-url": "WPORG_ZIP_URL", ...CREDENTIALS },
    outputs: new Set(["version", "revision", "previous-stable"]),
  },
  "set-stable": {
    inputs: { "plugin-slug": "WPORG_SLUG", version: "WPORG_VERSION", ...EXPECTED, ...CREDENTIALS },
    outputs: new Set(["version", "revision"]),
  },
  "update-trunk": {
    inputs: { "plugin-slug": "WPORG_SLUG", version: "WPORG_VERSION", ...EXPECTED, ...CREDENTIALS },
    outputs: new Set(["version", "revision"]),
  },
};

function block(text: string, key: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `${key}:`);
  if (start === -1) return "";
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].length > 0 && !/^\s/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return `${out.join("\n")}\n`;
}

function named(section: string): Record<string, string> {
  const parts = section.split(/^  ([a-z-]+):\n/m);
  const out: Record<string, string> = {};
  for (let i = 1; i < parts.length; i += 2) {
    out[parts[i]] = parts[i + 1] ?? "";
  }
  return out;
}

function read(...segments: string[]): string {
  return fs.readFileSync(path.join(...segments), "utf8");
}

describe("wporg-svn action metadata", () => {
  test("each action matches its script", () => {
    for (const [action, { inputs, outputs }] of Object.entries(ACTIONS_SPEC)) {
      const text = read(ACTIONS, action, "action.yml");
      const script = read(ACTIONS, action, `${action}.sh`);
      const declared = named(block(text, "inputs"));
      expect(new Set(Object.keys(declared))).toEqual(new Set(Object.keys(inputs)));

      for (const [name, body] of Object.entries(declared)) {
        expect(body).toContain(OPTIONAL.has(name) ? "required: false" : "required: true");
      }

      expect(text).toMatch(/^  using: composite$/m);
      const steps = block(text, "runs");
      const shellCount = (steps.match(/shell: bash/g) ?? []).length;
      const runCount = (steps.match(/run:/g) ?? []).length;
      expect(shellCount).toBe(runCount);

      for (const match of steps.matchAll(/run: (.*)/g)) {
        expect(match[1]).not.toContain("${{");
      }
      expect(steps).toContain(`run: bash "$GITHUB_ACTION_PATH/${action}.sh"`);
      expect(steps).toMatch(/uses: oven-sh\/setup-bun@[0-9a-f]{40}/);
      expect(steps).toMatch(/bun-version: '[0-9]+\.[0-9]+\.[0-9]+'/);

      const main = steps.slice(steps.indexOf("id: release"));
      for (const [name, variable] of Object.entries(inputs)) {
        expect(main).toContain(`${variable}: \${{ inputs.${name} }}`);
      }

      const declaredOutputs = named(block(text, "outputs"));
      expect(new Set(Object.keys(declaredOutputs))).toEqual(outputs);
      const emitted = new Set([...script.matchAll(/^output ([a-z-]+) /gm)].map((m) => m[1]));
      expect(emitted).toEqual(outputs);
      for (const [name, body] of Object.entries(declaredOutputs)) {
        expect(body).toContain(`value: \${{ steps.release.outputs.${name} }}`);
      }
    }
  });

  test("the zip url and password are masked first", () => {
    for (const action of Object.keys(ACTIONS_SPEC)) {
      const steps = block(read(ACTIONS, action, "action.yml"), "runs");
      const maskIdx = steps.indexOf("::add-mask::");
      const releaseIdx = steps.indexOf("id: release");
      expect(maskIdx).toBeGreaterThan(-1);
      expect(maskIdx).toBeLessThan(releaseIdx);
      expect(steps.slice(0, releaseIdx)).toContain("${{ inputs.wporg-password }}");
      if (action === "tag") {
        expect(steps.slice(0, releaseIdx)).toContain("${{ inputs.zip-url }}");
      }
    }
  });

  test("mask values are escaped for the runner", () => {
    const env = {
      PATH: process.env.PATH ?? "",
      ZIP_URL: "https://h/a%25b?sig=x%2F",
      PASSWORD: "p%41ss\r",
    };
    for (const action of Object.keys(ACTIONS_SPEC)) {
      const steps = block(read(ACTIONS, action, "action.yml"), "runs");
      const match = /run: (.*::add-mask::.*)/.exec(steps);
      expect(match).not.toBeNull();
      const proc = Bun.spawnSync(["bash", "-c", match![1]], { env, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode).toBe(0);
      const out = new TextDecoder().decode(proc.stdout);
      expect(out).toContain("::add-mask::p%2541ss%0D\n");
      if (action === "tag") {
        expect(out).toContain("::add-mask::https://h/a%2525b?sig=x%252F\n");
      }
    }
  });

  test("the readme example is the linted example file", () => {
    const readme = read(ACTIONS, "README.md");
    const example = read(ACTIONS, "examples", "release.yml");
    expect(readme).toContain(`\`\`\`yaml\n${example}\`\`\`\n`);
  });

  test("tag.sh MAX_ZIP_BYTES matches archive.ts MAX_ARCHIVE_BYTES", () => {
    const tagScript = read(ACTIONS, "tag", "tag.sh");
    const match = /^MAX_ZIP_BYTES=(\d+)$/m.exec(tagScript);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(MAX_ARCHIVE_BYTES);
  });
});
