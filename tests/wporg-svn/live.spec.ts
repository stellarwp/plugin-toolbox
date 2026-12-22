/**
 * Read-only checks against real wordpress.org plugins. Opt-in: WPORG_LIVE=1.
 *
 * Nothing here writes to wordpress.org. The read helpers never write, every write
 * in the mirror test goes to a local file:// repository, and the write guard is
 * first on PATH for all of it.
 *
 *   WPORG_LIVE=1 bun test tests/wporg-svn/live.spec.ts
 *   WPORG_LIVE_PLUGINS  plugins for the read checks (comma-separated)
 *   WPORG_LIVE_MIRROR   plugins for the mirror release (comma-separated)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extract } from "../../.github/actions/wporg-svn/lib/archive.ts";
import { compare, isVersion, pluginVersion, stableTag } from "../../.github/actions/wporg-svn/lib/release.ts";
import { ActionHarness, Repo, TESTS, baseEnv, readTree, treesEqual } from "./support.ts";

const LIVE = process.env.WPORG_LIVE === "1";
const PLUGINS = (process.env.WPORG_LIVE_PLUGINS ?? "the-events-calendar,event-tickets,kadence-blocks,give").split(",");
const MIRROR = (process.env.WPORG_LIVE_MIRROR ?? "image-widget,advanced-post-manager,the-events-calendar").split(",");
const SVN_ROOT = "https://plugins.svn.wordpress.org";

const describeLive = LIVE ? describe : describe.skip;

function zipUrl(slug: string, version: string): string {
  return `https://downloads.wordpress.org/plugin/${slug}.${version}.zip`;
}

describeLive("wporg-svn live reads", () => {
  let tmp: string;
  let env: Record<string, string>;
  const cache = new Map<string, { code: number; stdout: string; stderr: string; seen: Record<string, string> }>();

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wporg-live-")));
    env = { ...baseEnv(tmp), TMPDIR: tmp };
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function readPlugin(slug: string) {
    const cached = cache.get(slug);
    if (cached) return cached;
    const proc = Bun.spawnSync(["bash", path.join(TESTS, "live_reads.sh"), slug], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    const seen: Record<string, string> = {};
    for (const line of stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq !== -1) seen[line.slice(0, eq)] = line.slice(eq + 1);
    }
    const entry = { code: proc.exitCode, stdout, stderr, seen };
    cache.set(slug, entry);
    return entry;
  }

  test("read helpers against real plugins", () => {
    for (const slug of PLUGINS) {
      const { code, seen } = readPlugin(slug);
      expect(code).toBe(0);
      expect(seen.revision).toMatch(/^\d+$/);
      expect(seen["trunk-readme"]).toBe("file");
      expect(seen["stable-kind"]).toBe("dir");
      expect(seen["probe-kind"]).toBe("absent");
      expect(seen.tags.split(",")).toContain(seen.stable);
    }
  });

  test("a missing plugin is an error not an absence", () => {
    const { code, stdout, seen } = readPlugin("zz-no-such-plugin-0000");
    expect(code).not.toBe(0);
    expect(seen.revision).toBeUndefined();
    expect(stdout).toMatch(/SVN read failed while reading zz-no-such-plugin-0000: \w/);
  });

  test("parsers on real release zips", () => {
    for (const slug of PLUGINS) {
      const { seen } = readPlugin(slug);
      const stable = seen.stable;
      const folder = fs.mkdtempSync(path.join(tmp, "zip-"));
      const zipPath = path.join(folder, "release.zip");
      const dl = Bun.spawnSync(["curl", "-q", "-fsSL", "--proto", "=https", "-o", zipPath, zipUrl(slug, stable)]);
      expect(dl.exitCode).toBe(0);
      const outDir = path.join(folder, "out");
      fs.mkdirSync(outDir);
      const root = extract(zipPath, outDir);
      expect(pluginVersion(root)).toBe(stable);
      expect(stableTag(fs.readFileSync(path.join(root, "readme.txt")))).toBe(stable);
    }
  });

  test("the guard refuses a commit from a real working copy", () => {
    const wc = path.join(tmp, "wc");
    const co = Bun.spawnSync(["svn", "checkout", "--non-interactive", "--depth", "empty", `${SVN_ROOT}/${PLUGINS[0]}/trunk`, wc], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(co.exitCode).toBe(0);
    const ci = Bun.spawnSync(["svn", "commit", "--non-interactive", "-m", "never", wc], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ci.exitCode).toBe(99);
    expect(new TextDecoder().decode(ci.stderr)).toContain("write-guard: refused");
  });
});

describeLive("wporg-svn live mirror release", () => {
  test("real releases through all three actions", async () => {
    for (const slug of MIRROR) {
      const h = new ActionHarness(slug);
      try {
        const realSvn = (...args: string[]) => {
          const proc = Bun.spawnSync(["svn", "--non-interactive", ...args], {
            env: h.env,
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(proc.exitCode).toBe(0);
          return Buffer.from(proc.stdout);
        };

        const readme = realSvn("cat", `${SVN_ROOT}/${slug}/trunk/readme.txt`);
        const version = stableTag(readme);
        const names = realSvn("list", `${SVN_ROOT}/${slug}/tags/`).toString("utf8").replaceAll("/", "").trim().split(/\s+/);
        const older = names.filter((n) => isVersion(n) && compare(n, version) < 0);
        older.sort((a, b) => compare(a, b));
        const previous = older[older.length - 1];

        const work = fs.mkdtempSync(path.join(h.tmp, "mirror-"));
        const exported = path.join(work, "previous");
        realSvn("export", "-q", "--ignore-externals", `${SVN_ROOT}/${slug}/tags/${previous}`, exported);
        if (stableTag(fs.readFileSync(path.join(exported, "readme.txt"))) !== previous) {
          continue;
        }
        const local = new Repo(work, h.env, slug);
        local.svn(["import", "-q", "--no-ignore", "--no-auto-props", "-m", "seed", exported, local.url("seed")]);
        local.mucc(["rm", local.url("trunk"), "mv", local.url("seed"), local.url("trunk")]);
        local.mucc(["cp", "HEAD", local.url("trunk"), local.url(`tags/${previous}`)]);

        const common = { WPORG_SLUG: slug, WPORG_SVN_TEST_ROOT: local.root };
        const tagged = await h.runAction("tag", { WPORG_ZIP_URL: zipUrl(slug, version), ...common });
        expect(tagged.code).toBe(0);
        expect(tagged.outputs.version).toBe(version);
        expect(tagged.outputs["previous-stable"]).toBe(previous);

        const realTag = path.join(work, "real-tag");
        realSvn("export", "-q", "--ignore-externals", `${SVN_ROOT}/${slug}/tags/${version}`, realTag);
        const localTag = local.tree(`tags/${version}`);
        expect(treesEqual(localTag, readTree(realTag))).toBe(true);

        expect((await h.runAction("set-stable", { WPORG_VERSION: version, ...common })).code).toBe(0);
        expect((await h.runAction("update-trunk", { WPORG_VERSION: version, ...common })).code).toBe(0);
        expect(treesEqual(local.tree("trunk"), localTag)).toBe(true);
        expect(stableTag(local.cat("trunk/readme.txt"))).toBe(version);
      } finally {
        h.cleanup();
      }
    }
  });
});
