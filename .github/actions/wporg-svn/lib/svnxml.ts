#!/usr/bin/env bun
/**
 * Answer questions about the XML that svn prints. The XML arrives on stdin.
 */

export class XmlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XmlParseError";
  }
}

export interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITY_MAP = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

function isValidXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function decodeEntities(raw: string): string {
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    const amp = raw.indexOf("&", pos);
    if (amp === -1) {
      out += raw.slice(pos);
      break;
    }
    out += raw.slice(pos, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi === -1) {
      throw new XmlParseError("unescaped '&' in XML");
    }
    const entity = raw.slice(amp + 1, semi);
    if (/^#x[0-9a-fA-F]+$/.test(entity)) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (!isValidXmlChar(code)) {
        throw new XmlParseError(`invalid character reference: &${entity};`);
      }
      out += String.fromCodePoint(code);
    } else if (/^#[0-9]+$/.test(entity)) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (!isValidXmlChar(code)) {
        throw new XmlParseError(`invalid character reference: &${entity};`);
      }
      out += String.fromCodePoint(code);
    } else {
      const mapped = ENTITY_MAP.get(entity);
      if (mapped === undefined) {
        throw new XmlParseError(`unknown or malformed entity: &${entity};`);
      }
      out += mapped;
    }
    pos = semi + 1;
  }
  return out;
}

function isNameStart(ch: string): boolean {
  return /[A-Za-z_:]/.test(ch);
}

function isNameChar(ch: string): boolean {
  return /[A-Za-z0-9._:-]/.test(ch);
}

export function parseXml(input: string): XmlNode {
  const src = input.startsWith("\ufeff") ? input.slice(1) : input;
  for (let i = 0; i < src.length; ) {
    const code = src.codePointAt(i)!;
    if (!isValidXmlChar(code)) {
      throw new XmlParseError(`illegal XML character: U+${code.toString(16).toUpperCase()}`);
    }
    i += code > 0xffff ? 2 : 1;
  }
  let pos = 0;
  const len = src.length;

  function skipWs(): void {
    while (pos < len && (src[pos] === " " || src[pos] === "\t" || src[pos] === "\r" || src[pos] === "\n")) {
      pos++;
    }
  }

  function skipComment(): void {
    const end = src.indexOf("-->", pos + 4);
    if (end === -1) throw new XmlParseError("unterminated comment");
    const body = src.slice(pos + 4, end);
    if (body.includes("--") || body.endsWith("-")) {
      throw new XmlParseError("malformed comment");
    }
    pos = end + 3;
  }

  function skipPI(): void {
    pos += 2;
    const target = readName();
    if (target.toLowerCase() === "xml") {
      throw new XmlParseError("misplaced or invalid XML declaration");
    }
    if (pos < len && !src.startsWith("?>", pos)) {
      const beforeWs = pos;
      skipWs();
      if (pos === beforeWs) {
        throw new XmlParseError("malformed processing instruction");
      }
    }
    const end = src.indexOf("?>", pos);
    if (end === -1) throw new XmlParseError("unterminated processing instruction");
    pos = end + 2;
  }

  function skipMisc(allowDoctype: boolean): void {
    let sawDoctype = false;
    while (pos < len) {
      skipWs();
      if (src.startsWith("<?", pos)) {
        skipPI();
      } else if (src.startsWith("<!--", pos)) {
        skipComment();
      } else if (allowDoctype && !sawDoctype && src.startsWith("<!DOCTYPE", pos)) {
        pos += 9;
        const beforeWs = pos;
        skipWs();
        if (pos === beforeWs) {
          throw new XmlParseError("malformed DOCTYPE");
        }
        readName();
        const end = src.indexOf(">", pos);
        if (end === -1) throw new XmlParseError("unterminated DOCTYPE");
        pos = end + 1;
        sawDoctype = true;
      } else {
        break;
      }
    }
  }

  function readName(): string {
    if (pos >= len || !isNameStart(src[pos])) {
      throw new XmlParseError("expected XML name");
    }
    const start = pos;
    pos++;
    while (pos < len && isNameChar(src[pos])) {
      pos++;
    }
    return src.slice(start, pos);
  }

  function parseElement(): XmlNode {
    if (src[pos] !== "<") throw new XmlParseError("expected '<'");
    pos++;
    const tag = readName();
    const attrs: Record<string, string> = Object.create(null);

    while (pos < len) {
      const beforeWs = pos;
      skipWs();
      if (src.startsWith("/>", pos)) {
        pos += 2;
        return { tag, attrs, children: [], text: "" };
      }
      if (src[pos] === ">") {
        pos++;
        break;
      }
      if (pos === beforeWs) {
        throw new XmlParseError("expected whitespace between attributes");
      }
      const attrName = readName();
      skipWs();
      if (src[pos] !== "=") throw new XmlParseError("expected '=' after attribute name");
      pos++;
      skipWs();
      const quote = src[pos];
      if (quote !== '"' && quote !== "'") throw new XmlParseError("expected attribute quote");
      pos++;
      const valStart = pos;
      const valEnd = src.indexOf(quote, pos);
      if (valEnd === -1) throw new XmlParseError("unterminated attribute value");
      const rawVal = src.slice(valStart, valEnd);
      if (rawVal.includes("<")) throw new XmlParseError("unescaped '<' in attribute");
      if (Object.hasOwn(attrs, attrName)) {
        throw new XmlParseError(`duplicate attribute: ${attrName}`);
      }
      attrs[attrName] = decodeEntities(rawVal);
      pos = valEnd + 1;
    }

    const children: XmlNode[] = [];
    const textParts: string[] = [];

    while (pos < len) {
      if (src.startsWith("</", pos)) {
        pos += 2;
        const closeTag = readName();
        skipWs();
        if (src[pos] !== ">") throw new XmlParseError("expected '>' in closing tag");
        pos++;
        if (closeTag !== tag) {
          throw new XmlParseError(`mismatched closing tag: </${closeTag}> for <${tag}>`);
        }
        return { tag, attrs, children, text: textParts.join("") };
      }
      if (src.startsWith("<!--", pos)) {
        skipComment();
      } else if (src.startsWith("<![CDATA[", pos)) {
        const end = src.indexOf("]]>", pos + 9);
        if (end === -1) throw new XmlParseError("unterminated CDATA");
        textParts.push(src.slice(pos + 9, end));
        pos = end + 3;
      } else if (src.startsWith("<?", pos)) {
        skipPI();
      } else if (src[pos] === "<") {
        children.push(parseElement());
      } else {
        const nextLt = src.indexOf("<", pos);
        if (nextLt === -1) throw new XmlParseError(`unclosed tag <${tag}>`);
        const rawText = src.slice(pos, nextLt);
        if (rawText.includes("]]>")) {
          throw new XmlParseError("illegal ']]>' in character data");
        }
        textParts.push(decodeEntities(rawText));
        pos = nextLt;
      }
    }

    throw new XmlParseError(`unclosed tag <${tag}>`);
  }

  if (src.startsWith("<?xml") && (len === 5 || !isNameChar(src[5]))) {
    const xmlDecl =
      /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/.exec(
        src,
      );
    if (!xmlDecl) {
      throw new XmlParseError("malformed XML declaration");
    }
    const encoding = xmlDecl[1] ?? xmlDecl[2];
    if (encoding !== undefined && encoding.toLowerCase() !== "utf-8") {
      throw new XmlParseError(`unsupported XML encoding: ${encoding}`);
    }
    pos = xmlDecl[0].length;
  }

  skipMisc(true);
  if (pos >= len || src[pos] !== "<") {
    throw new XmlParseError("missing root element");
  }
  const root = parseElement();
  skipMisc(false);
  if (pos !== len) {
    throw new XmlParseError("unexpected trailing content");
  }
  return root;
}

export function* iterTag(node: XmlNode, tag: string): Generator<XmlNode> {
  if (node.tag === tag) {
    yield node;
  }
  for (const child of node.children) {
    yield* iterTag(child, tag);
  }
}

export function findChild(node: XmlNode, tag: string): XmlNode | undefined {
  return node.children.find((child) => child.tag === tag);
}

export function findText(node: XmlNode, tag: string): string | undefined {
  const child = findChild(node, tag);
  return child ? child.text : undefined;
}

// Checked-out bytes differ from repository bytes under these, or content comes
// from another location. An exact artifact release cannot keep them.
export const TRANSFORMING = new Set(["svn:eol-style", "svn:externals", "svn:keywords", "svn:special"]);

const USAGE = `Usage:
  svnxml.ts kind NAME     print dir, file or absent for NAME in \`svn list --xml\`
  svnxml.ts names         print every entry name in \`svn list --xml\`
  svnxml.ts check-props   exit 1 when \`svn proplist -R --xml\` shows a property
                          that rewrites file bytes or pulls content from elsewhere
  svnxml.ts diff-empty    exit 0 when \`svn diff --summarize --xml\` lists nothing
`;

function isValidCliArgs(argv: string[]): boolean {
  const [command = "", ...args] = argv;
  return (
    (command === "kind" && args.length === 1) ||
    (command === "names" && args.length === 0) ||
    (command === "check-props" && args.length === 0) ||
    (command === "diff-empty" && args.length === 0)
  );
}

export function runSvnXml(
  argv: string[],
  xmlInput: string,
  writeOut: (s: string) => void = (s) => process.stdout.write(s),
  writeErr: (s: string) => void = (s) => process.stderr.write(s),
): number {
  const [command = "", ...args] = argv;

  if (!isValidCliArgs(argv)) {
    writeErr(USAGE);
    return 2;
  }

  let doc: XmlNode;
  try {
    doc = parseXml(xmlInput);
  } catch {
    writeErr("error: unreadable svn XML\n");
    return 3;
  }

  if (command === "kind") {
    let found = "absent";
    for (const entry of iterTag(doc, "entry")) {
      if (findText(entry, "name") === args[0]) {
        found = entry.attrs.kind ?? "absent";
        break;
      }
    }
    writeOut(`${found}\n`);
  } else if (command === "names") {
    for (const entry of iterTag(doc, "entry")) {
      const name = findText(entry, "name");
      if (name !== undefined) {
        writeOut(`${name}\n`);
      }
    }
  } else if (command === "check-props") {
    const counts = new Map<string, number>();
    for (const prop of iterTag(doc, "property")) {
      const name = prop.attrs.name;
      if (name && TRANSFORMING.has(name)) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    for (const name of [...counts.keys()].sort()) {
      writeErr(`error: ${counts.get(name)} path(s) set ${name}\n`);
    }
    return counts.size > 0 ? 1 : 0;
  } else if (command === "diff-empty") {
    let changed = 0;
    for (const _ of iterTag(doc, "path")) {
      changed++;
    }
    if (changed > 0) {
      writeErr(`${changed} path(s) differ\n`);
      return 1;
    }
  }
  return 0;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (!isValidCliArgs(argv)) {
    process.stderr.write(USAGE);
    process.exit(2);
  }
  let xmlInput: string;
  try {
    const raw = await Bun.stdin.bytes();
    xmlInput = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    process.stderr.write("error: unreadable svn XML\n");
    process.exit(3);
  }
  process.exit(runSvnXml(argv, xmlInput));
}
