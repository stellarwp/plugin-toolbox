/**
 * tag: create tags/<version> in one commit, as a copy of the stable tag that matches the ZIP exactly.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ActionHarness,
  type ActionResult,
  type FileTree,
  NEXT,
  SIGNATURE,
  SLUG,
  STABLE,
  asBytes,
  expectedTree,
  hasSvnTools,
  makeZip,
  makeZipWithUnicodeEntry,
  plugin,
  treesEqual,
  writeFileRel,
} from "./support.ts";

const describeSvn = hasSvnTools() || process.env.CI ? describe : describe.skip;

describeSvn("wporg-svn tag", () => {
  let h: ActionHarness;

  beforeEach(() => {
    h = new ActionHarness();
    h.repo.seed("1.0", STABLE);
    h.repo.mucc(["propset", "svn:ignore", "*.php", h.repo.url("tags/1.0/src")]);
  });

  afterEach(() => {
    h.cleanup();
  });

  function serve(files?: FileTree, wrapper?: string, routePath = "/release.zip"): string {
    h.https.routes[routePath] = makeZip(files ?? NEXT, wrapper);
    return `${h.https.url}${routePath}?sig=${SIGNATURE}`;
  }

  async function runTag(zipUrl?: string, env: Record<string, string | null | undefined> = {}): Promise<ActionResult> {
    const merged = { ...env };
    if (!("WPORG_ZIP_URL" in merged)) {
      merged.WPORG_ZIP_URL = zipUrl ?? serve();
    }
    return h.runAction("tag", merged);
  }

  function frozen() {
    return {
      trunk: h.repo.tree("trunk"),
      stable: h.repo.tree("tags/1.0"),
      assets: h.repo.tree("assets"),
    };
  }

  function assertSuccess(res: ActionResult) {
    expect(res.code).toBe(0);
  }

  function assertFailure(res: ActionResult, pattern: RegExp) {
    expect(res.code).not.toBe(0);
    expect(res.log).toMatch(pattern);
    expect(res.outputs).toEqual({});
  }

  async function rejected(
    pattern: RegExp,
    files?: FileTree,
    env: Record<string, string | null | undefined> = {},
  ): Promise<ActionResult> {
    const head = h.repo.head();
    const before = frozen();
    const res = await runTag(files !== undefined ? serve(files) : undefined, env);
    assertFailure(res, pattern);
    expect(h.repo.head()).toBe(head);
    const after = frozen();
    expect(treesEqual(after.trunk, before.trunk)).toBe(true);
    expect(treesEqual(after.stable, before.stable)).toBe(true);
    expect(treesEqual(after.assets, before.assets)).toBe(true);
    return res;
  }

  function writeReadme(stable: string): string {
    const p = path.join(h.repo.staging, `readme-${stable}.txt`);
    fs.writeFileSync(p, plugin("1.0", stable)["readme.txt"] as string);
    return p;
  }

  test("prepares the new tag from the artifact", async () => {
    const before = frozen();
    const snapshot = h.repo.head();
    const result = await runTag();
    assertSuccess(result);

    const revision = Number.parseInt(result.outputs.revision, 10);
    expect(result.outputs.version).toBe("1.1");
    expect(result.outputs["previous-stable"]).toBe("1.0");
    expect(revision).toBe(snapshot + 1);
    expect(treesEqual(h.repo.tree("tags/1.1"), expectedTree(NEXT))).toBe(true);

    const after = frozen();
    expect(treesEqual(after.trunk, before.trunk)).toBe(true);
    expect(treesEqual(after.stable, before.stable)).toBe(true);
    expect(treesEqual(after.assets, before.assets)).toBe(true);

    const changed = h.repo.changed(revision);
    expect(changed).toContainEqual(["A", `/${SLUG}/tags/1.1`]);
    expect(changed.every(([, p]) => p === `/${SLUG}/tags/1.1` || p.startsWith(`/${SLUG}/tags/1.1/`))).toBe(true);
    const log = h.repo.svn(["log", "-v", "--xml", "-r", String(revision), h.repo.root]).toString("utf8");
    expect(log).toContain(`copyfrom-path="/${SLUG}/tags/1.0"`);
    expect(log).toContain(`copyfrom-rev="${snapshot}"`);
  });

  test("binary files are added byte for byte", async () => {
    assertSuccess(await runTag());
    expect(h.repo.cat("tags/1.1/lang/new.mo")).toEqual(NEXT["lang/new.mo"] as Buffer);
    expect(h.repo.props("tags/1.1/lang/new.mo")[""]).toEqual({ "svn:mime-type": "application/octet-stream" });
  });

  test("inherited auto-props never reach new files", async () => {
    h.repo.mucc(["propset", "svn:auto-props", "*.php = svn:eol-style=native;svn:keywords=Id\n", h.repo.url()]);
    assertSuccess(await runTag());
    const props = h.repo.props("tags/1.1");
    const bad = Object.entries(props).filter(([, vals]) => "svn:eol-style" in vals || "svn:keywords" in vals);
    expect(bad).toEqual([]);
    expect(treesEqual(h.repo.tree("tags/1.1"), expectedTree(NEXT))).toBe(true);
  });

  test("the stable tag is downloaded once and nothing else", async () => {
    const snapshot = h.repo.head();
    assertSuccess(await runTag());
    const calls = h.svnCalls();
    expect(calls.filter((c) => c[0] !== "svn")).toEqual([]);
    const checkouts = calls.filter((c) => c.includes("checkout") || c.includes("co"));
    expect(checkouts.length).toBe(1);
    expect(checkouts[0]).toContain("empty");
    expect(checkouts[0]).toContain(`${h.repo.url("tags")}@${snapshot}`);
    const copies = calls.filter((c) => c.includes("copy") || c.includes("cp"));
    expect(copies.length).toBe(1);
    expect(copies[0]).toContain(`${h.repo.url("tags/1.0")}@${snapshot}`);
    expect(copies[0]).toContain("--ignore-externals");
    const remoteProplist = calls.filter((c) => c.includes("proplist") && c.some((a) => a.startsWith("file:")));
    expect(remoteProplist).toEqual([]);
  });

  test("an artifact identical to the stable tag writes nothing", async () => {
    h.repo.mucc(["rm", h.repo.url("tags/1.0")]);
    h.repo.putTree("tags/1.0", NEXT);
    await rejected(/the artifact is identical to tags\/1\.0; there is nothing to release/);
    expect(h.repo.exists("tags/1.1")).toBe(false);
  });

  test("adds and deletes are batched", async () => {
    const extra: FileTree = { "naïve résumé.txt": "u" };
    for (let i = 0; i < 20; i++) extra[`new/${i}.txt`] = "n";
    for (let i = 0; i < 5; i++) extra[`top${i}@x.txt`] = "t";
    const files = plugin("1.1", undefined, extra);
    assertSuccess(await runTag(serve(files)));
    const calls = h.svnCalls();
    expect(calls.filter((c) => c.includes("add")).length).toBe(1);
    expect(calls.filter((c) => c.includes("rm")).length).toBe(1);
    expect(treesEqual(h.repo.tree("tags/1.1"), expectedTree(files))).toBe(true);
  });

  test("unchanged files keep their history", async () => {
    assertSuccess(await runTag());
    const log = h.repo.svn(["log", "-q", h.repo.url("tags/1.1/keep.txt")]).toString("utf8");
    expect((log.match(/\nr/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  test("accepts a wrapped archive of any name", async () => {
    assertSuccess(await runTag(serve(undefined, "build-output-xyz")));
    expect(treesEqual(h.repo.tree("tags/1.1"), expectedTree(NEXT))).toBe(true);
  });

  test("Info-ZIP archives keep non-ASCII names", async () => {
    if (!Bun.which("zip")) return;
    const source = fs.mkdtempSync(path.join(h.tmp, "info-zip-src-"));
    for (const [rel, data] of Object.entries(asBytes(NEXT))) {
      if (rel.endsWith("/")) {
        fs.mkdirSync(path.join(source, rel), { recursive: true });
      } else {
        writeFileRel(source, rel, data ?? Buffer.alloc(0));
      }
    }
    const built = path.join(h.tmp, "info-zip.zip");
    const proc = Bun.spawnSync(["zip", "-qr", built, "."], { cwd: source });
    expect(proc.exitCode).toBe(0);
    h.https.routes["/info-zip.zip"] = fs.readFileSync(built);
    assertSuccess(await runTag(`${h.https.url}/info-zip.zip?sig=${SIGNATURE}`));
    expect(treesEqual(h.repo.tree("tags/1.1"), expectedTree(NEXT))).toBe(true);
  });

  test("an entry with two names is rejected before any write", async () => {
    const cases = [["src/intended.php"], ["src/café.php", "src/intended.php"]];
    for (let i = 0; i < cases.length; i++) {
      h.https.routes[`/two-names-${i}.zip`] = makeZipWithUnicodeEntry(
        NEXT,
        Buffer.from("src/café.php", "utf8"),
        cases[i],
      );
      await rejected(/an entry has two different names/, undefined, {
        WPORG_ZIP_URL: `${h.https.url}/two-names-${i}.zip?sig=${SIGNATURE}`,
      });
    }
  });

  test("version comes from the plugin header not the filename", async () => {
    const result = await runTag(serve(undefined, undefined, "/fixture-plugin.9.9.zip"));
    assertSuccess(result);
    expect(result.outputs.version).toBe("1.1");
  });

  test("version must be newer than stable", async () => {
    for (const version of ["1.0", "1.0.0", "01.0", "0.9", "0.10"]) {
      await rejected(/not newer than the stable 1\.0/, plugin(version));
    }
  });

  test("artifact readme must name the version exactly", async () => {
    await rejected(/Stable Tag in the artifact readme\.txt is not 1\.1/, plugin("1.1", "1.0"));
    await rejected(/Stable Tag in the artifact readme\.txt is not 1\.1/, plugin("1.1", "1.1.0"));
  });

  test("prerelease versions are rejected", async () => {
    await rejected(/not a numeric version/, plugin("1.1-beta", "1.1-beta"));
  });

  test("first releases are not supported", async () => {
    h.repo.mucc(["put", writeReadme("trunk"), h.repo.url("trunk/readme.txt")]);
    await rejected(/trunk\/readme\.txt Stable Tag is not a numeric version/);
  });

  test("stable tag directory must exist", async () => {
    h.repo.mucc(["put", writeReadme("0.9"), h.repo.url("trunk/readme.txt")]);
    await rejected(/tags\/0\.9 does not exist/);
  });

  test("existing destination is never reused", async () => {
    h.repo.putTree("tags/1.1", plugin("1.1"));
    const existing = h.repo.tree("tags/1.1");
    await rejected(/tags\/1\.1 already exists/);
    expect(treesEqual(h.repo.tree("tags/1.1"), existing)).toBe(true);
  });

  test("equivalent spelling of the destination counts as existing", async () => {
    h.repo.putTree("tags/1.1.0", plugin("1.1.0", "1.1.0"));
    await rejected(/tags\/1\.1 already exists/);
  });

  test("unsafe archives cause zero writes", async () => {
    const noReadme: FileTree = { ...NEXT };
    delete noReadme["readme.txt"];
    const cases: Array<[string, FileTree]> = [
      ["traversal", { ...NEXT, "../evil.php": "x" }],
      ["vcs metadata", { ...NEXT, ".svn/wc.db": "x" }],
      ["two plugins", { ...NEXT, "other.php": "<?php\n/*\n * Plugin Name: Other\n */\n" }],
      ["no readme", noReadme],
    ];
    for (const [, files] of cases) {
      await rejected(/error: /, files);
    }
  });

  test("content transforming source properties are rejected", async () => {
    const cases: Array<[string, string, string]> = [
      ["svn:eol-style", "tags/1.0/keep.txt", "native"],
      ["svn:keywords", "tags/1.0/src/a.php", "native"],
      ["svn:externals", "tags/1.0/src", "lib https://example.invalid/lib"],
      ["svn:special", "tags/1.0/keep.txt", "*"],
    ];
    for (const [prop, target, value] of cases) {
      h.repo.mucc(["propset", prop, value, h.repo.url(target)]);
      await rejected(new RegExp(prop));
      h.repo.mucc(["propdel", prop, h.repo.url(target)]);
    }
  });

  test("properties carried by the copy that made the stable tag are rejected", async () => {
    h.repo.mucc(["propset", "svn:keywords", "Id", h.repo.url("trunk/src/a.php")]);
    h.repo.mucc(["rm", h.repo.url("tags/1.0"), "cp", "HEAD", h.repo.url("trunk"), h.repo.url("tags/1.0")]);
    await rejected(/svn:keywords/);
  });

  test("download must be https", async () => {
    await rejected(/zip-url must be an https:\/\/ URL/, undefined, {
      WPORG_ZIP_URL: "http://127.0.0.1/release.zip",
    });
  });

  test("redirects to plain http are refused", async () => {
    h.https.routes["/redirect.zip"] = () =>
      new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:9/release.zip" } });
    await rejected(/downloading zip-url failed/, undefined, {
      WPORG_ZIP_URL: `${h.https.url}/redirect.zip?sig=${SIGNATURE}`,
    });
  });

  test("untrusted certificates are refused", async () => {
    const url = serve();
    await rejected(/downloading zip-url failed/, undefined, {
      WPORG_ZIP_URL: url,
      CURL_CA_BUNDLE: null,
    });
  });

  test("missing artifact fails", async () => {
    await rejected(/downloading zip-url failed \(HTTP 404\)/, undefined, {
      WPORG_ZIP_URL: `${h.https.url}/missing.zip?sig=${SIGNATURE}`,
    });
  });

  test("curl runs under a file size limit", async () => {
    const seen = path.join(h.tmp, "ulimit");
    h.wrap("curl", `bash -c "ulimit -f" > '${seen}'\nexec "$NEXT" "$@"`);
    assertSuccess(await runTag());
    expect(Number.parseInt(fs.readFileSync(seen, "utf8").trim(), 10)).toBe(256 * 1024 + 1);
  });

  test("downloads past the size limit are named", async () => {
    for (const status of [63, 153]) {
      h.wrap("curl", `exit ${status}`);
      await rejected(/downloading zip-url failed: the ZIP is larger than 256 MiB/);
    }
  });

  test("credentials never reach the artifact host", async () => {
    assertSuccess(await runTag());
    for (const req of h.https.requests) {
      const lowerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
      expect(lowerKeys).not.toContain("authorization");
      expect(JSON.stringify(req)).not.toContain("fixture-user");
    }
  });
});
