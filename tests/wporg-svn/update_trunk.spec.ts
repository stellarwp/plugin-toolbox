/**
 * update-trunk: replace trunk with tags/<version> in one atomic, revision-pinned commit.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  ActionHarness,
  type ActionResult,
  SLUG,
  hasSvnTools,
  plugin,
  treesEqual,
  writeFileRel,
} from "./support.ts";

const describeSvn = hasSvnTools() || process.env.CI ? describe : describe.skip;

describeSvn("wporg-svn update-trunk", () => {
  let h: ActionHarness;
  let snapshot: number;

  function pointTrunkAt(stable: string): void {
    const readme = writeFileRel(h.repo.staging, `readme-${stable}.txt`, plugin(stable)["readme.txt"] as string);
    h.repo.mucc(["put", readme, h.repo.url("trunk/readme.txt")]);
  }

  beforeEach(() => {
    h = new ActionHarness();
    h.repo.seed("1.0", plugin("1.0", undefined, { "dev-only.txt": "trunk work", "src/old.php": "<?php //" }));
    h.repo.putTree(
      "tags/1.1",
      plugin("1.1", undefined, {
        "src/new.php": "<?php // new",
        "empty/": null,
        "img/logo.png": Buffer.from("\x89PNG", "latin1"),
      }),
    );
    h.repo.mucc([
      "propset", "svn:mime-type", "image/png", h.repo.url("tags/1.1/img/logo.png"),
      "propset", "custom:flag", "on", h.repo.url("tags/1.1"),
    ]);
    pointTrunkAt("1.1");
    snapshot = h.repo.head();
  });

  afterEach(() => {
    h.cleanup();
  });

  async function updateTrunk(version = "1.1", env: Record<string, string | null | undefined> = {}): Promise<ActionResult> {
    return h.runAction("update-trunk", { WPORG_VERSION: version, ...env });
  }

  function assertFailure(res: ActionResult, pattern: RegExp) {
    expect(res.code).not.toBe(0);
    expect(res.log).toMatch(pattern);
    expect(res.outputs).toEqual({});
  }

  test("replaces trunk with the tag in one revision", async () => {
    const tagTree = h.repo.tree("tags/1.1");
    const tagProps = h.repo.props("tags/1.1");
    const untouched = { stable: h.repo.tree("tags/1.0"), assets: h.repo.tree("assets") };
    const result = await updateTrunk();
    expect(result.code).toBe(0);

    const revision = Number.parseInt(result.outputs.revision, 10);
    expect(result.outputs.version).toBe("1.1");
    expect(revision).toBe(snapshot + 1);
    expect(h.repo.changed(revision)).toEqual([["R", `/${SLUG}/trunk`]]);
    expect(treesEqual(h.repo.tree("trunk"), tagTree)).toBe(true);
    expect(h.repo.props("trunk")).toEqual(tagProps);
    expect(treesEqual(h.repo.tree("tags/1.0"), untouched.stable)).toBe(true);
    expect(treesEqual(h.repo.tree("assets"), untouched.assets)).toBe(true);

    const log = h.repo.svn(["log", "-v", "--xml", "-r", String(revision), h.repo.root]).toString("utf8");
    expect(log).toContain(`copyfrom-path="/${SLUG}/tags/1.1"`);
    expect(log).toContain(`copyfrom-rev="${snapshot}"`);
  });

  test("never checks out or transfers the tree", async () => {
    expect((await updateTrunk()).code).toBe(0);
    const forbidden = new Set(["checkout", "co", "export", "update", "up", "commit", "ci", "import"]);
    const seen = h.svnCalls().flat().filter((arg) => forbidden.has(arg));
    expect(seen).toEqual([]);
  });

  test("identical trunk is a verified no-op", async () => {
    expect((await updateTrunk()).code).toBe(0);
    const head = h.repo.head();
    const result = await updateTrunk();
    expect(result.code).toBe(0);
    expect(h.repo.head()).toBe(head);
    expect(result.outputs).toEqual({ version: "1.1", revision: String(head) });
    expect(result.summary).toMatch(/no-op/i);
  });

  test("property or empty directory differences are not a no-op", async () => {
    const changes: Array<string[]> = [
      ["propset", "custom:flag", "off", h.repo.url("trunk")],
      ["propdel", "svn:mime-type", h.repo.url("trunk/img/logo.png")],
      ["mkdir", h.repo.url("trunk/extra-empty")],
    ];
    for (const change of changes) {
      expect((await updateTrunk()).code).toBe(0);
      h.repo.mucc(change);
      const head = h.repo.head();
      const result = await updateTrunk();
      expect(result.code).toBe(0);
      expect(Number.parseInt(result.outputs.revision, 10)).toBe(head + 1);
      expect(h.repo.props("trunk")).toEqual(h.repo.props("tags/1.1"));
    }
  });

  test("refuses until set-stable points at the version", async () => {
    pointTrunkAt("1.0");
    const head = h.repo.head();
    const trunk = h.repo.tree("trunk");
    const result = await updateTrunk();
    assertFailure(result, /the trunk\/readme\.txt Stable Tag is not 1\.1 at r\d+; run set-stable for 1\.1 first/);
    expect(h.repo.head()).toBe(head);
    expect(treesEqual(h.repo.tree("trunk"), trunk)).toBe(true);
  });

  test("trunk follows a rollback by set-stable", async () => {
    expect((await updateTrunk()).code).toBe(0);
    expect((await h.runAction("set-stable", { WPORG_VERSION: "1.0" })).code).toBe(0);
    expect((await updateTrunk("1.0")).code).toBe(0);
    expect(treesEqual(h.repo.tree("trunk"), h.repo.tree("tags/1.0"))).toBe(true);
  });

  test("expected revision refuses a tag changed after approval", async () => {
    const approved = h.repo.lastChanged("tags/1.1");
    h.repo.mucc(["put", writeFileRel(h.repo.staging, "late.php", "<?php // after QA"), h.repo.url("tags/1.1/late.php")]);
    const head = h.repo.head();
    const trunk = h.repo.tree("trunk");
    const result = await updateTrunk("1.1", { WPORG_EXPECTED_REVISION: String(approved) });
    assertFailure(result, new RegExp(`tags/1\\.1 last changed at r${head}, not at the expected r${approved}`));
    expect(h.repo.head()).toBe(head);
    expect(treesEqual(h.repo.tree("trunk"), trunk)).toBe(true);
    expect((await updateTrunk("1.1", { WPORG_EXPECTED_REVISION: String(head) })).code).toBe(0);
  });

  test("missing tag fails without writing", async () => {
    assertFailure(await updateTrunk("1.5"), /tags\/1\.5 does not exist/);
    expect(h.repo.head()).toBe(snapshot);
  });

  test("missing trunk fails without writing", async () => {
    h.repo.mucc(["rm", h.repo.url("trunk")]);
    const head = h.repo.head();
    assertFailure(await updateTrunk(), /trunk does not exist/);
    expect(h.repo.head()).toBe(head);
  });

  test("invalid version fails", async () => {
    assertFailure(await updateTrunk("1.1-rc1"), /version must be/);
    expect(h.repo.head()).toBe(snapshot);
  });

  test("concurrent edit inside trunk aborts the whole replacement", async () => {
    const racer = path.join(h.repo.staging, "racer.php");
    const racerContent = "<?php // someone else's trunk work\n";
    fs.writeFileSync(racer, racerContent);
    const marker = path.join(h.repo.staging, "race-once");
    fs.writeFileSync(marker, "");
    h.repo.hook(
      "start-commit",
      `if [ -e '${marker}' ]; then
  rm '${marker}'
  svnmucc --non-interactive -m racer put '${racer}' '${h.repo.url("trunk/src/old.php")}' >/dev/null
fi\n`,
    );
    const result = await updateTrunk();
    assertFailure(result, /out of date/);
    expect(h.repo.cat("trunk/src/old.php").toString("utf8")).toBe(racerContent);
    expect("dev-only.txt" in h.repo.tree("trunk")).toBe(true);
    expect(h.repo.head()).toBe(snapshot + 1);
  });

  test("copies the snapshot even if the tag changes afterwards", async () => {
    const tagAtSnapshot = h.repo.tree("tags/1.1");
    const racer = path.join(h.repo.staging, "edited.php");
    fs.writeFileSync(racer, "<?php // edited after the snapshot\n");
    const marker = path.join(h.repo.staging, "raced");
    h.wrap(
      "svnmucc",
      `if [ ! -e '${marker}' ]; then
  touch '${marker}'
  "$NEXT" --non-interactive -m racer put '${racer}' '${h.repo.url("tags/1.1/src/new.php")}' >/dev/null
fi
exec "$NEXT" "$@"`,
    );
    expect((await updateTrunk()).code).toBe(0);
    expect(treesEqual(h.repo.tree("trunk"), tagAtSnapshot)).toBe(true);
    expect(treesEqual(h.repo.tree("trunk"), h.repo.tree("tags/1.1"))).toBe(false);
  });

  test("rejected transaction leaves trunk intact", async () => {
    const trunk = h.repo.tree("trunk");
    h.repo.hook("pre-commit", "echo 'rejected by policy' >&2\nexit 1\n");
    const result = await updateTrunk();
    assertFailure(
      result,
      /trunk does not match tags\/1\.1 at r\d+; check who else is committing \(svn log\) before rerunning/,
    );
    expect(h.repo.head()).toBe(snapshot);
    expect(treesEqual(h.repo.tree("trunk"), trunk)).toBe(true);
  });

  test("edit between snapshot and write aborts the replacement", async () => {
    const racer = path.join(h.repo.staging, "racer.php");
    const racerContent = "<?php // after the snapshot\n";
    fs.writeFileSync(racer, racerContent);
    const marker = path.join(h.repo.staging, "raced");
    h.wrap(
      "svnmucc",
      `if [ ! -e '${marker}' ]; then
  touch '${marker}'
  "$NEXT" --non-interactive -m racer put '${racer}' '${h.repo.url("trunk/src/old.php")}' >/dev/null
fi
exec "$NEXT" "$@"`,
    );
    const result = await updateTrunk();
    assertFailure(result, /out of date/);
    expect(h.repo.cat("trunk/src/old.php").toString("utf8")).toBe(racerContent);
    expect("dev-only.txt" in h.repo.tree("trunk")).toBe(true);
  });
});
