/**
 * set-stable: copy tags/<version>/readme.txt over trunk/readme.txt, server-side only.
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

describeSvn("wporg-svn set-stable", () => {
  let h: ActionHarness;

  beforeEach(() => {
    h = new ActionHarness();
    h.repo.seed("1.0");
    h.repo.putTree("tags/1.1", plugin("1.1"));
  });

  afterEach(() => {
    h.cleanup();
  });

  async function setStable(version = "1.1", env: Record<string, string | null | undefined> = {}): Promise<ActionResult> {
    return h.runAction("set-stable", { WPORG_VERSION: version, ...env });
  }

  function assertFailure(res: ActionResult, pattern: RegExp) {
    expect(res.code).not.toBe(0);
    expect(res.log).toMatch(pattern);
    expect(res.outputs).toEqual({});
  }

  test("copies the tag readme into trunk and nothing else", async () => {
    const before = h.repo.head();
    const trunkBefore = h.repo.tree("trunk");
    const result = await setStable();
    expect(result.code).toBe(0);

    const revision = Number.parseInt(result.outputs.revision, 10);
    expect(result.outputs.version).toBe("1.1");
    expect(revision).toBe(before + 1);
    expect(h.repo.changed(revision)).toEqual([["M", `/${SLUG}/trunk/readme.txt`]]);
    expect(h.repo.cat("trunk/readme.txt")).toEqual(h.repo.cat("tags/1.1/readme.txt"));
    const trunkAfter = h.repo.tree("trunk");
    delete trunkBefore["readme.txt"];
    delete trunkAfter["readme.txt"];
    expect(treesEqual(trunkAfter, trunkBefore)).toBe(true);
  });

  test("preserves the exact readme bytes", async () => {
    const readme = Buffer.from("=== X ===\r\nStable tag: 1.2\r\n\r\nShort.\r\n\u2713 bytes \t \r\n", "utf8");
    h.repo.putTree("tags/1.2", { ...plugin("1.2"), "readme.txt": readme });
    expect((await setStable("1.2")).code).toBe(0);
    expect(h.repo.cat("trunk/readme.txt")).toEqual(readme);
  });

  test("identical readme is a verified no-op", async () => {
    expect((await setStable()).code).toBe(0);
    const head = h.repo.head();
    const result = await setStable();
    expect(result.code).toBe(0);
    expect(h.repo.head()).toBe(head);
    expect(result.outputs).toEqual({ version: "1.1", revision: String(head) });
    expect(result.summary).toMatch(/no-op/i);
  });

  test("can select an older tag", async () => {
    expect((await setStable("1.1")).code).toBe(0);
    expect((await setStable("1.0")).code).toBe(0);
    expect(h.repo.cat("trunk/readme.txt")).toEqual(h.repo.cat("tags/1.0/readme.txt"));
  });

  test("expected revision refuses a tag changed after approval", async () => {
    const approved = h.repo.lastChanged("tags/1.1");
    h.repo.mucc(["put", writeFileRel(h.repo.staging, "late.php", "<?php // after QA"), h.repo.url("tags/1.1/late.php")]);
    const head = h.repo.head();
    const result = await setStable("1.1", { WPORG_EXPECTED_REVISION: String(approved) });
    assertFailure(result, new RegExp(`tags/1\\.1 last changed at r${head}, not at the expected r${approved}`));
    expect(h.repo.head()).toBe(head);
    expect((await setStable("1.1", { WPORG_EXPECTED_REVISION: String(head) })).code).toBe(0);
  });

  test("expected revision refuses an edit to an existing file in the tag", async () => {
    const existing = h.repo.url("tags/1.1/fixture-plugin.php");
    const edits: Array<string[]> = [
      ["put", writeFileRel(h.repo.staging, "edited.php", "<?php // after QA"), existing],
      ["propset", "qa", "changed", existing],
    ];
    for (const actions of edits) {
      const approved = h.repo.lastChanged("tags/1.1");
      h.repo.mucc(actions);
      const head = h.repo.head();
      assertFailure(
        await setStable("1.1", { WPORG_EXPECTED_REVISION: String(approved) }),
        new RegExp(`tags/1\\.1 last changed at r${head}, not at the expected r${approved}`),
      );
      expect(h.repo.head()).toBe(head);
    }
  });

  test("expected revision must be a revision number", async () => {
    const head = h.repo.head();
    for (const value of ["abc", "0", "05", "r5", "5 ", "-1"]) {
      assertFailure(await setStable("1.1", { WPORG_EXPECTED_REVISION: value }), /expected-revision must be a revision number/);
    }
    expect(h.repo.head()).toBe(head);
  });

  test("missing tag fails without writing", async () => {
    const head = h.repo.head();
    assertFailure(await setStable("1.5"), /tags\/1\.5 does not exist/);
    expect(h.repo.head()).toBe(head);
  });

  test("tag without readme fails", async () => {
    h.repo.mucc(["rm", h.repo.url("tags/1.1/readme.txt")]);
    const head = h.repo.head();
    assertFailure(await setStable(), /tags\/1\.1\/readme\.txt/);
    expect(h.repo.head()).toBe(head);
  });

  test("trunk readme must be a file", async () => {
    h.repo.mucc(["rm", h.repo.url("trunk/readme.txt"), "mkdir", h.repo.url("trunk/readme.txt")]);
    const head = h.repo.head();
    assertFailure(await setStable(), /trunk\/readme\.txt/);
    expect(h.repo.head()).toBe(head);
  });

  test("mismatched stable tag fails", async () => {
    h.repo.putTree("tags/1.2", plugin("1.2", "1.1"));
    h.repo.putTree("tags/1.3", plugin("1.3", "1.3.0"));
    const head = h.repo.head();
    assertFailure(await setStable("1.2"), /Stable Tag .*is not 1\.2/);
    assertFailure(await setStable("1.3"), /Stable Tag .*is not 1\.3/);
    expect(h.repo.head()).toBe(head);
  });

  test("content transforming properties fail", async () => {
    h.repo.mucc(["propset", "svn:keywords", "Id", h.repo.url("tags/1.1/readme.txt")]);
    const head = h.repo.head();
    assertFailure(await setStable(), /svn:keywords/);
    expect(h.repo.head()).toBe(head);
  });

  test("invalid inputs fail before any svn access", async () => {
    const head = h.repo.head();
    for (const version of ["", "v1.1", "1.1-beta", "trunk", "1.1 ", "../1.1"]) {
      assertFailure(await setStable(version), /version must be/);
    }
    for (const slug of ["", "Fixture", "../fixture", "fixture plugin", "fixture--plugin", "-fixture", "a/b", "%2e"]) {
      assertFailure(await setStable("1.1", { WPORG_SLUG: slug }), /plugin-slug must be/);
    }
    expect(h.repo.head()).toBe(head);
  });

  test("missing credentials fail", async () => {
    assertFailure(await setStable("1.1", { WPORG_PASSWORD: "" }), /wporg-username and wporg-password/);
    assertFailure(await setStable("1.1", { WPORG_USERNAME: null }), /wporg-username and wporg-password/);
  });

  test("concurrent trunk readme edit is never overwritten", async () => {
    const racer = path.join(h.repo.staging, "racer-readme.txt");
    const racerContent = "=== X ===\nStable tag: 1.0\n\nEdited by someone else.\n";
    fs.writeFileSync(racer, racerContent);
    const marker = path.join(h.repo.staging, "race-once");
    fs.writeFileSync(marker, "");
    h.repo.hook(
      "start-commit",
      `if [ -e '${marker}' ]; then
  rm '${marker}'
  svnmucc --non-interactive -m racer put '${racer}' '${h.repo.url("trunk/readme.txt")}' >/dev/null
fi\n`,
    );
    const result = await setStable();
    assertFailure(result, /out of date|conflict/i);
    expect(h.repo.cat("trunk/readme.txt").toString("utf8")).toBe(racerContent);
    expect(result.log).toMatch(
      /trunk\/readme\.txt does not match tags\/1\.1\/readme\.txt at r\d+; check who else is committing \(svn log\) before rerunning/,
    );
    expect(result.log).not.toMatch(/not changed by this run/);
  });

  test("edit between snapshot and write is never overwritten", async () => {
    const racer = path.join(h.repo.staging, "racer-readme.txt");
    const racerContent = "=== X ===\nStable tag: 1.0\n\nEdited after the snapshot.\n";
    fs.writeFileSync(racer, racerContent);
    const marker = path.join(h.repo.staging, "raced");
    h.wrap(
      "svnmucc",
      `if [ ! -e '${marker}' ]; then
  touch '${marker}'
  "$NEXT" --non-interactive -m racer put '${racer}' '${h.repo.url("trunk/readme.txt")}' >/dev/null
fi
exec "$NEXT" "$@"`,
    );
    const result = await setStable();
    assertFailure(result, /out of date/);
    expect(h.repo.cat("trunk/readme.txt").toString("utf8")).toBe(racerContent);
  });
});
