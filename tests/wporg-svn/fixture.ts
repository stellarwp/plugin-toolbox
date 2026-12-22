#!/usr/bin/env bun
/**
 * The end-to-end fixture for CI: a file:// plugin repository at release 1.0,
 * and a local HTTPS host serving the 1.1 ZIP. Nothing here talks to wordpress.org.
 *
 * Usage:
 *   fixture.ts up DIR           create the fixture in DIR, write DIR/env (KEY=value
 *                               lines for $GITHUB_ENV), then serve until killed
 *   fixture.ts check DIR VERSION  exit 0 when tags/VERSION and trunk both match the
 *                               artifact and trunk's Stable Tag is VERSION
 */

import fs from "node:fs";
import path from "node:path";
import {
  HttpsServer,
  NEXT,
  Repo,
  STABLE,
  baseEnv,
  expectedTree,
  makeZip,
  treesEqual,
} from "./support.ts";

async function up(folder: string): Promise<void> {
  const home = path.join(folder, "home");
  fs.mkdirSync(home, { recursive: true });
  const repo = new Repo(folder, baseEnv(home));
  repo.seed("1.0", STABLE);
  const https = new HttpsServer();
  https.routes["/release.zip"] = makeZip(NEXT, "fixture-plugin");
  const tmpEnv = path.join(folder, "env.tmp");
  fs.writeFileSync(
    tmpEnv,
    `WPORG_SVN_TEST_ROOT=${repo.root}\nCURL_CA_BUNDLE=${https.ca}\nFIXTURE_ZIP_URL=${https.url}/release.zip?sig=fixture\n`,
  );
  fs.renameSync(tmpEnv, path.join(folder, "env"));
  // Keep serving until terminated.
  await new Promise(() => {});
}

function check(folder: string, version: string): number {
  const repo = new Repo(folder, baseEnv(path.join(folder, "home")), undefined, false);
  const expected = expectedTree(NEXT);
  const problems: string[] = [];
  for (const subPath of [`tags/${version}`, "trunk"]) {
    if (!treesEqual(repo.tree(subPath), expected)) {
      problems.push(subPath);
    }
  }
  const readme = repo.cat("trunk/readme.txt");
  if (!readme.includes(Buffer.from(`Stable tag: ${version}`, "utf8"))) {
    problems.push("trunk/readme.txt Stable Tag");
  }
  console.log(problems.length === 0 ? "end state ok" : `end state wrong: ${problems.join(", ")}`);
  return problems.length > 0 ? 1 : 0;
}

const args = process.argv.slice(2);
if (args[0] === "up" && args.length === 2) {
  await up(args[1]);
} else if (args[0] === "check" && args.length === 3) {
  process.exit(check(args[1], args[2]));
} else {
  process.stderr.write("Usage:\n  fixture.ts up DIR\n  fixture.ts check DIR VERSION\n");
  process.exit(2);
}
