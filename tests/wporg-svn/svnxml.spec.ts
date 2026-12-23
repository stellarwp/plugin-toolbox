import { describe, expect, test } from "bun:test";
import { XmlParseError, parseXml, runSvnXml } from "../../.github/actions/wporg-svn/lib/svnxml.ts";

function execXml(argv: string[], xml: string): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const code = runSvnXml(
    argv,
    xml,
    (s) => {
      out += s;
    },
    (s) => {
      err += s;
    },
  );
  return { code, out, err };
}

describe("wporg-svn svnxml", () => {
  const listXml = `<?xml version="1.0" encoding="UTF-8"?>
<lists>
  <list path="file:///repo/tags">
    <entry kind="dir"><name>1.0</name></entry>
    <entry kind="file"><name>readme.txt</name></entry>
    <entry kind="file"><name>a &amp; b.txt</name></entry>
  </list>
</lists>`;

  test("kind returns dir, file, or absent", () => {
    expect(execXml(["kind", "1.0"], listXml)).toEqual({ code: 0, out: "dir\n", err: "" });
    expect(execXml(["kind", "readme.txt"], listXml)).toEqual({ code: 0, out: "file\n", err: "" });
    expect(execXml(["kind", "a & b.txt"], listXml)).toEqual({ code: 0, out: "file\n", err: "" });
    expect(execXml(["kind", "missing"], listXml)).toEqual({ code: 0, out: "absent\n", err: "" });
  });

  test("names prints all entry names", () => {
    expect(execXml(["names"], listXml)).toEqual({ code: 0, out: "1.0\nreadme.txt\na & b.txt\n", err: "" });
  });

  test("check-props detects transforming properties and ignores safe ones", () => {
    const clean = `<?xml version="1.0"?><properties><target path="a"><property name="svn:mime-type">image/png</property></target></properties>`;
    expect(execXml(["check-props"], clean)).toEqual({ code: 0, out: "", err: "" });

    const dirty = `<?xml version="1.0"?><properties>
      <target path="a"><property name="svn:keywords">Id</property><property name="svn:eol-style">native</property></target>
      <target path="b"><property name="svn:keywords">Rev</property></target>
    </properties>`;
    const res = execXml(["check-props"], dirty);
    expect(res.code).toBe(1);
    expect(res.err).toBe("error: 1 path(s) set svn:eol-style\nerror: 2 path(s) set svn:keywords\n");
  });

  test("diff-empty returns 0 when empty and 1 when paths differ", () => {
    const empty = `<?xml version="1.0"?><diff><paths></paths></diff>`;
    expect(execXml(["diff-empty"], empty)).toEqual({ code: 0, out: "", err: "" });

    const changed = `<?xml version="1.0"?><diff><paths><path item="modified">a.php</path><path item="added">b.php</path></paths></diff>`;
    expect(execXml(["diff-empty"], changed)).toEqual({ code: 1, out: "", err: "2 path(s) differ\n" });
  });

  test("unreadable XML exits 3", () => {
    for (const bad of [
      "<not xml",
      "",
      "<a></b>",
      "<a attr='1></a>",
      "<properties><target path='a'><property name='svn:keywords' name='safe'>Id</property></target></properties>",
      "<lists><list><entry kind='file'><name>a & b</name></entry></list></lists>",
      "<lists><list><entry kind='file'><name>&amp</name></entry></list></lists>",
      "<lists><list><entry kind='file'><name>&toString;</name></entry></list></lists>",
      "<lists><list><entry kind='file'><name>&#0;</name></entry></list></lists>",
      "<diff><paths>\0</paths></diff>",
      "<diff><paths>bad]]></paths></diff>",
      "<diff><!-- bad -- comment --><paths></paths></diff>",
      "<diff><!-- bad ---><paths></paths></diff>",
      "<? ?><diff><paths></paths></diff>",
      "<?xml?><diff><paths/></diff>",
      " <?xml version='1.0'?><diff><paths/></diff>",
      "<diff><?xml version='1.0'?><paths/></diff>",
      "<?XML version='1.0'?><diff><paths/></diff>",
      "<?xml version='2.0'?><diff><paths/></diff>",
      "<?xml version='1.0' encoding='UTF-16'?><diff><paths/></diff>",
      "<?xml version='1.0' ENCODING='UTF-8'?><diff><paths/></diff>",
      "<?xml version='1.0' standalone='YES'?><diff><paths/></diff>",
      "<?xml version='1.0' encoding='US-ASCII'?><diff><!-- café --><paths/></diff>",
      "<diff><paths/></diff><!DOCTYPE diff>",
      "<!DOCTYPE><diff><paths/></diff>",
      "<!DOCTYPEdiff><diff><paths/></diff>",
    ]) {
      const res = execXml(["diff-empty"], bad);
      expect(res.code).toBe(3);
      expect(res.err).toContain("unreadable svn XML");
      expect(() => parseXml(bad)).toThrow(XmlParseError);
    }
  });

  test("invalid usage exits 2", () => {
    expect(execXml(["unknown"], listXml).code).toBe(2);
    expect(execXml(["kind"], listXml).code).toBe(2);
  });
});
