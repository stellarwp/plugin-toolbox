/**
 * Version, readme Stable Tag and plugin header parsing.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ReleaseError,
  compare,
  equivalents,
  isVersion,
  pluginVersion,
  stableTag,
} from "../../.github/actions/wporg-svn/lib/release.ts";
import { writeFileRel } from "./support.ts";

const README = (stable: string) => `=== Fixture Plugin ===
Contributors: someone
Tags: events
Requires at least: 6.0
Tested up to: 6.6
Stable tag: ${stable}
License: GPLv2

A short description.

== Changelog ==

= 1.0 =
* Stable tag: 9.9 is only an example in the body.
`;

const PLUGIN = (version: string) => `<?php
/**
 * Plugin Name: Fixture Plugin
 * Description: Test fixture.
 * Version: ${version}
 */
`;

describe("wporg-svn release versions", () => {
  test("accepts numeric dotted versions", () => {
    for (const good of ["0", "1", "1.2", "1.2.3.4", "01.2", "99999999999999999999.1"]) {
      expect(isVersion(good)).toBe(true);
    }
  });

  test("rejects everything else", () => {
    const bad = [
      "", " ", "trunk", "v1.2", "1.2-beta", "1..2", ".1", "1.", "1.2 ", " 1.2",
      "1.2\n", "١.٢", "1,2", "1.2a", "+1", "1.2/3", "1e3",
    ];
    for (const value of bad) {
      expect(isVersion(value)).toBe(false);
    }
  });

  test("compares components as integers", () => {
    const cases: Array<[string, string, number]> = [
      ["1.10", "1.9", 1],
      ["1.9", "1.10", -1],
      ["1.2", "1.2.0", 0],
      ["01.2", "1.2", 0],
      ["1.2.0.1", "1.2", 1],
      ["2", "1.99.99", 1],
      ["99999999999999999999.1", "99999999999999999999", 1],
      ["10", "9.9999", 1],
    ];
    for (const [left, right, expected] of cases) {
      expect(compare(left, right)).toBe(expected);
    }
  });

  test("compare refuses invalid versions", () => {
    expect(() => compare("1.2-beta", "1.2")).toThrow(ReleaseError);
  });

  test("equivalents finds other spellings of a version", () => {
    const names = ["1.2", "1.2.0", "01.2", "1.3", "trunk-copy", "1.2-beta"];
    expect(equivalents("1.2", names)).toEqual(["1.2", "1.2.0", "01.2"]);
  });
});

describe("wporg-svn stableTag", () => {
  const parse = (text: string | Uint8Array) =>
    stableTag(typeof text === "string" ? Buffer.from(text, "utf8") : text);

  test("reads the header field", () => {
    expect(parse(README("1.2.3"))).toBe("1.2.3");
  });

  test("ignores examples in the body", () => {
    expect(parse(README("1.0"))).toBe("1.0");
  });

  test("handles CRLF, BOM, case and whitespace", () => {
    const text = "\ufeff=== X ===\r\nContributors: a\r\nSTABLE TAG:   2.0.1   \r\n\r\nShort.\r\n";
    expect(parse(text)).toBe("2.0.1");
  });

  test("handles CR-only line endings", () => {
    expect(parse("=== X ===\rStable tag: 3.1\r\rShort.\r")).toBe("3.1");
  });

  test("allows blank lines inside the header", () => {
    expect(parse("=== X ===\nContributors: a\n\nStable tag: 1.4\n\nShort.\n")).toBe("1.4");
  });

  test("header ends at the short description", () => {
    const text = "=== X ===\nContributors: a\n\nShort description.\n\nStable tag: 1.4\n";
    expect(() => parse(text)).toThrow(/no Stable Tag/);
  });

  test("unknown field after blank line ends the header", () => {
    const text = "=== X ===\nContributors: a\n\nNote: hi\nStable tag: 1.4\n";
    expect(() => parse(text)).toThrow(/no Stable Tag/);
  });

  test("readme without title line", () => {
    expect(parse("Stable tag: 1.5\nLicense: GPL\n\nShort.\n")).toBe("1.5");
  });

  test("github-style title underline", () => {
    expect(parse("Fixture\n=======\nStable tag: 1.6\n\nShort.\n")).toBe("1.6");
  });

  test("bulleted field", () => {
    expect(parse("=== X ===\n* Stable tag: 1.7\n\nShort.\n")).toBe("1.7");
  });

  test("rejects duplicate fields", () => {
    const text = "=== X ===\nStable tag: 1.2\nstable tag: 1.3\n\nShort.\n";
    expect(() => parse(text)).toThrow(/2 Stable Tag/);
  });

  test("rejects missing field", () => {
    expect(() => parse("=== X ===\nContributors: a\n\nShort.\n")).toThrow(/no Stable Tag/);
  });

  test("never truncates an invalid suffix", () => {
    expect(parse(README("1.2-beta"))).toBe("1.2-beta");
    expect(parse(README("1.2-"))).toBe("1.2-");
  });

  test("returns non-numeric values for the caller to reject", () => {
    expect(parse(README("trunk"))).toBe("trunk");
  });

  test("rejects UTF-16", () => {
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from("Stable tag: 1.0\n", "utf16le");
    expect(() => parse(Buffer.concat([bom, body]))).toThrow(/UTF-16/);
  });
});

describe("wporg-svn pluginVersion", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wporg-release-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("reads the version header", () => {
    writeFileRel(root, "fixture.php", PLUGIN("1.2.3"));
    expect(pluginVersion(root)).toBe("1.2.3");
  });

  test("any root PHP filename works", () => {
    writeFileRel(root, "some-other-name.php", PLUGIN("2.0"));
    writeFileRel(root, "uninstall.php", "<?php\n// nothing\n");
    expect(pluginVersion(root)).toBe("2.0");
  });

  test("only root-level files count", () => {
    writeFileRel(root, "src/fixture.php", PLUGIN("1.0"));
    expect(() => pluginVersion(root)).toThrow(/no root PHP file/);
  });

  test("rejects two plugin files", () => {
    writeFileRel(root, "a.php", PLUGIN("1.0"));
    writeFileRel(root, "b.php", PLUGIN("1.0"));
    expect(() => pluginVersion(root)).toThrow(/2 root PHP files/);
  });

  test("rejects duplicate version headers", () => {
    writeFileRel(root, "a.php", `${PLUGIN("1.0")} * Version: 1.1\n`);
    expect(() => pluginVersion(root)).toThrow(/2 Version headers/);
  });

  test("rejects duplicate plugin name headers", () => {
    writeFileRel(root, "a.php", `${PLUGIN("1.0")} * Plugin Name: Other\n`);
    expect(() => pluginVersion(root)).toThrow(/2 Plugin Name headers/);
  });

  test("rejects missing or empty version", () => {
    writeFileRel(root, "a.php", "<?php\n/*\n * Plugin Name: X\n * Version:   \n */\n");
    expect(() => pluginVersion(root)).toThrow(/no Version header/);
  });

  test("rejects invalid version", () => {
    writeFileRel(root, "a.php", PLUGIN("1.2-beta"));
    expect(() => pluginVersion(root)).toThrow(/not a numeric version/);
  });

  test("only reads the first 8 KiB", () => {
    const padding = `<?php\n/*\n * Plugin Name: X\n${" *\n".repeat(4096)}`;
    writeFileRel(root, "a.php", `${padding} * Version: 1.0\n */\n`);
    expect(() => pluginVersion(root)).toThrow(/no Version header/);
  });

  test("a duplicate past 8 KiB is invisible", () => {
    const text = `${PLUGIN("1.0")}//${"x".repeat(9000)}\n * Version: 2.0\n`;
    writeFileRel(root, "a.php", text);
    expect(pluginVersion(root)).toBe("1.0");
  });

  test("strips comment terminators", () => {
    writeFileRel(root, "a.php", "<?php /* Plugin Name: X\nVersion: 1.4 */\n");
    expect(pluginVersion(root)).toBe("1.4");
  });

  test("handles BOM and CR-only endings", () => {
    writeFileRel(
      root,
      "a.php",
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("<?php\r/*\r * Plugin Name: X\r * Version: 1.5\r */\r", "utf8"),
      ]),
    );
    expect(pluginVersion(root)).toBe("1.5");
  });

  test("empty plugin name is not a plugin", () => {
    writeFileRel(root, "a.php", PLUGIN("1.0"));
    writeFileRel(root, "b.php", "<?php\n/*\n * Plugin Name:\n * Version: 9\n */\n");
    writeFileRel(root, "c.php", "<?php\n/*\n * Plugin Name: 0\n * Version: 9\n */\n");
    expect(pluginVersion(root)).toBe("1.0");
  });

  test("ignores non-PHP and directories named like PHP", () => {
    writeFileRel(root, "a.php", PLUGIN("1.0"));
    writeFileRel(root, "B.PHP", PLUGIN("9.0"));
    writeFileRel(root, "dir.php/x.txt", "x");
    expect(pluginVersion(root)).toBe("1.0");
  });
});
