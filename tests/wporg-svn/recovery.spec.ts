import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(180_000);
import fs from "node:fs";
import path from "node:path";
import {
  ACTIONS,
  ActionHarness,
  type ActionResult,
  NEXT,
  PASSWORD,
  SIGNATURE,
  STABLE,
  expectedTree,
  hasSvnTools,
  makeZip,
  plugin,
  treesEqual,
} from "./support.ts";

const describeSvn = hasSvnTools() || process.env.CI ? describe : describe.skip;

describeSvn("wporg-svn recovery, races, errors, and secrets", () => {
  let h: ActionHarness;
  let zipUrl: string;

  beforeEach(() => {
    h = new ActionHarness();
    h.repo.seed("1.0", STABLE);
    h.https.routes["/release.zip"] = makeZip(NEXT);
    zipUrl = `${h.https.url}/release.zip?sig=${SIGNATURE}`;
  });

  afterEach(() => {
    h.cleanup();
  });

  async function runTag(env: Record<string, string | null | undefined> = {}): Promise<ActionResult> {
    return h.runAction("tag", { WPORG_ZIP_URL: zipUrl, ...env });
  }

  function staged(name: string, text: string): string {
    const p = path.join(h.repo.staging, name);
    fs.writeFileSync(p, text);
    return p;
  }

  function pointTrunkAt(stable: string): void {
    h.repo.mucc(["put", staged(`readme-${stable}.txt`, plugin(stable)["readme.txt"] as string), h.repo.url("trunk/readme.txt")]);
  }

  function onCommit(number: number, command: string): void {
    const count = path.join(h.repo.staging, "commit-count");
    h.repo.hook(
      "start-commit",
      `n=$(cat '${count}' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${count}'
if [ "$n" = ${number} ]; then ${command}; fi\n`,
    );
  }

  function assertFailure(res: ActionResult, pattern: RegExp) {
    expect(res.code).not.toBe(0);
    expect(res.log).toMatch(pattern);
    expect(res.outputs).toEqual({});
  }

  async function cancelDuring(hook: string, marker: string): Promise<ActionResult> {
    fs.writeFileSync(path.join(h.tmp, "github-output"), "");
    fs.writeFileSync(path.join(h.tmp, "github-summary"), "");
    const script = path.join(ACTIONS, "tag", "tag.sh");
    const proc = Bun.spawn(["setsid", "bash", script], {
      env: h.actionEnv({ WPORG_ZIP_URL: zipUrl }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const deadline = Date.now() + 120_000;
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      await Bun.sleep(200);
    }
    expect(fs.existsSync(marker)).toBe(true);
    process.kill(-proc.pid, "SIGTERM");
    const result = await h.finish(proc);
    expect(result.code).toBe(143);
    expect(result.outputs).toEqual({});
    return result;
  }

  function raceDuringDownload(...actions: string[]): void {
    const payload = h.https.routes["/release.zip"] as Buffer;
    h.https.routes["/release.zip"] = () => {
      h.repo.mucc(actions, "racer");
      return new Response(payload, { status: 200, headers: { "Content-Length": String(payload.length) } });
    };
  }

  function loseTheResponse(): void {
    h.wrap("svnmucc", '"$NEXT" "$@" >/dev/null 2>&1\necho "svnmucc: E175012: Connection timed out" >&2\nexit 1');
  }

  test("a rejected commit writes nothing and a rerun succeeds", async () => {
    const head = h.repo.head();
    h.repo.hook("pre-commit", "echo 'rejected by policy' >&2; exit 1\n");
    const result = await runTag();
    assertFailure(result, /the commit failed \(.*\) and tags\/1\.1 does not exist at r\d+, so nothing was written/);
    expect(result.log).toMatch(/Known revisions: snapshot r\d+, recheck r\d+\./);
    expect(h.repo.head()).toBe(head);
    h.repo.hook("pre-commit", "exit 0\n");
    expect((await runTag()).code).toBe(0);
    expect(treesEqual(h.repo.tree("tags/1.1"), expectedTree(NEXT))).toBe(true);
  });

  test("cancellation during the commit leaves no tag", async () => {
    const marker = path.join(h.repo.staging, "committing");
    h.repo.hook("pre-commit", `touch '${marker}'; sleep 30\n`);
    const result = await cancelDuring("pre-commit", marker);
    expect(result.log).toMatch(/Failed while committing tags\/1\.1/);
    expect(result.log).toMatch(/The commit's outcome is unknown: if tags\/1\.1 exists/);
    expect(h.repo.exists("tags/1.1")).toBe(false);
  });

  test("cancellation while the commit lands still warns", async () => {
    const marker = path.join(h.repo.staging, "committed");
    h.repo.hook("post-commit", `touch '${marker}'; sleep 30\n`);
    const result = await cancelDuring("post-commit", marker);
    expect(h.repo.exists("tags/1.1")).toBe(true);
    expect(result.log).toMatch(/if tags\/1\.1 exists, do not approve or release it/);
  });

  test("a failed verification reports what the tag now holds", async () => {
    h.wrap(
      "svn",
      'case " $* " in *" export "*) echo "svn: E175002: Connection reset" >&2; exit 1;; esac\nexec "$NEXT" "$@"',
    );
    const result = await runTag();
    assertFailure(result, /Failed while verifying tags\/1\.1/);
    expect(result.log).toMatch(/tags\/1\.1 was created at r\d+ but not verified.*Do not approve or release it/);
  });

  test("stable pointer moved during the download", async () => {
    const readme = staged("readme.txt", plugin("1.0", "0.9")["readme.txt"] as string);
    h.repo.mucc(["cp", "HEAD", h.repo.url("tags/1.0"), h.repo.url("tags/0.9")]);
    const head = h.repo.head();
    raceDuringDownload("put", readme, h.repo.url("trunk/readme.txt"));
    assertFailure(await runTag(), /Stable Tag changed after r\d+/);
    expect(h.repo.head()).toBe(head + 1);
    expect(h.repo.exists("tags/1.1")).toBe(false);
  });

  test("stable tag edited during the download", async () => {
    const head = h.repo.head();
    raceDuringDownload("put", staged("x.txt", "edited"), h.repo.url("tags/1.0/keep.txt"));
    assertFailure(await runTag(), /tags\/1\.0 changed after r\d+/);
    expect(h.repo.head()).toBe(head + 1);
    expect(h.repo.exists("tags/1.1")).toBe(false);
  });

  test("destination created during the download", async () => {
    const head = h.repo.head();
    raceDuringDownload("mkdir", h.repo.url("tags/1.1"));
    assertFailure(await runTag(), /tags\/1\.1 already exists at r\d+/);
    expect(h.repo.head()).toBe(head + 1);
  });

  test("destination created at write time is never overwritten", async () => {
    onCommit(1, `svnmucc --non-interactive -m racer mkdir '${h.repo.url("tags/1.1")}'`);
    const result = await runTag();
    assertFailure(result, /the commit reported an error .* and tags\/1\.1 now exists/);
    expect(result.log).toMatch(/cannot confirm that it created it\. Do not approve or release it/);
    expect(h.repo.tree("tags/1.1")).toEqual({});
  });

  test("an unrelated new tag does not block the commit", async () => {
    onCommit(1, `svnmucc --non-interactive -m racer mkdir '${h.repo.url("tags/0.5")}'`);
    expect((await runTag()).code).toBe(0);
    expect(treesEqual(h.repo.tree("tags/1.1"), expectedTree(NEXT))).toBe(true);
  });

  test("tag commit with a lost response is not trusted", async () => {
    h.wrap(
      "svn",
      'case " $* " in *" commit "*) "$NEXT" "$@" >/dev/null 2>&1\necho "svn: E175012: Connection timed out" >&2; exit 1;; esac\nexec "$NEXT" "$@"',
    );
    const result = await runTag();
    assertFailure(result, /the commit reported an error \(could not connect \(E175012\)\) and tags\/1\.1 now exists/);
    expect(result.log).toMatch(/cannot confirm that it created it/);
    expect(h.svnCalls().some((call) => call.includes("export"))).toBe(false);
    expect(h.repo.exists("tags/1.1")).toBe(true);
  });

  test("set-stable with a lost response says a rerun is safe", async () => {
    h.repo.putTree("tags/1.1", plugin("1.1"));
    loseTheResponse();
    assertFailure(
      await h.runAction("set-stable", { WPORG_VERSION: "1.1" }),
      /now matches tags\/1\.1\/readme\.txt\. Rerunning is safe/,
    );
    h.env.PATH = h.env.PATH.split(path.delimiter).slice(1).join(path.delimiter);
    const rerun = await h.runAction("set-stable", { WPORG_VERSION: "1.1" });
    expect(rerun.code).toBe(0);
    expect(rerun.summary).toMatch(/no-op/);
  });

  test("update-trunk with a lost response says a rerun is safe", async () => {
    h.repo.putTree("tags/1.1", plugin("1.1"));
    pointTrunkAt("1.1");
    loseTheResponse();
    assertFailure(
      await h.runAction("update-trunk", { WPORG_VERSION: "1.1" }),
      /trunk now matches tags\/1\.1\. Rerunning is safe/,
    );
  });

  test("authentication failure on the commit", async () => {
    h.wrap(
      "svn",
      'case " $* " in *" commit "*) echo "svn: E170001: Authorization failed" >&2; exit 1;; esac\nexec "$NEXT" "$@"',
    );
    const head = h.repo.head();
    assertFailure(await runTag(), /the commit failed \(authentication failed \(E170001\)\) and tags\/1\.1 does not exist/);
    expect(h.repo.head()).toBe(head);
  });

  test("TLS failure on a read is not absence", async () => {
    h.wrap(
      "svn",
      'case " $* " in *" list "*) echo "svn: E170013: Unable to connect" >&2; echo "svn: E230001: Server SSL certificate verification failed" >&2; exit 1;; esac\nexec "$NEXT" "$@"',
    );
    h.repo.putTree("tags/1.1", plugin("1.1"));
    for (const [action, env] of [
      ["set-stable", { WPORG_VERSION: "1.1" }],
      ["tag", { WPORG_ZIP_URL: zipUrl }],
    ] as const) {
      const result = await h.runAction(action, env);
      assertFailure(result, /SVN read failed while .*TLS certificate verification failed \(E170013 E230001\)/);
      expect(result.log).not.toMatch(/does not exist/);
    }
  });

  test("connection failure on a read is not absence", async () => {
    h.wrap(
      "svn",
      'case " $* " in *" list "*) echo "svn: E170013: Unable to connect" >&2; echo "svn: E175002: Connection reset" >&2; exit 1;; esac\nexec "$NEXT" "$@"',
    );
    const result = await h.runAction("update-trunk", { WPORG_VERSION: "1.1" });
    assertFailure(result, /could not connect \(E170013 E175002\)/);
    expect(result.log).not.toMatch(/does not exist/);
  });

  test("connection failure while copying the stable tag stops the tag", async () => {
    h.wrap(
      "svn",
      'case " $* " in *" copy "*) echo "svn: E170013: Unable to connect" >&2; echo "svn: E175002: Connection reset" >&2; exit 1;; esac\nexec "$NEXT" "$@"',
    );
    const head = h.repo.head();
    assertFailure(
      await runTag(),
      /SVN read failed while copying tags\/1\.0 into a working copy: could not connect \(E170013 E175002\)/,
    );
    expect(h.repo.head()).toBe(head);
  });

  test("permission failure is not absence", async () => {
    const db = path.join(h.repo.dir, "db");
    fs.chmodSync(db, 0);
    try {
      const result = await h.runAction("set-stable", { WPORG_VERSION: "1.1" });
      assertFailure(result, /SVN read failed while reading .*permission denied/);
      expect(result.log).not.toMatch(/does not exist/);
    } finally {
      fs.chmodSync(db, 0o755);
    }
  });

  test("a crash while looking for the destination stops the tag", async () => {
    h.wrap("bun", 'case " $* " in *" equivalents "*) exit 1;; esac\nexec "$NEXT" "$@"');
    const head = h.repo.head();
    assertFailure(await runTag(), /Failed while checking tags\/1\.1/);
    expect(h.repo.head()).toBe(head);
  });

  test("unreadable diff output stops update-trunk", async () => {
    h.repo.putTree("tags/1.1", plugin("1.1"));
    pointTrunkAt("1.1");
    h.wrap("svn", 'case " $* " in *" diff "*) echo "<not xml"; exit 0;; esac\nexec "$NEXT" "$@"');
    const head = h.repo.head();
    assertFailure(await h.runAction("update-trunk", { WPORG_VERSION: "1.1" }), /could not read svn's diff output/);
    expect(h.repo.head()).toBe(head);
  });

  test("password reaches svn only on stdin", async () => {
    const dump = path.join(h.tmp, "child-env");
    for (const tool of ["svn", "curl"]) {
      h.wrap(tool, `env >> '${dump}'\nexec "$NEXT" "$@"`);
    }
    expect((await runTag()).code).toBe(0);
    const argv = JSON.stringify(h.svnCalls());
    expect(argv).toContain("--password-from-stdin");
    expect(argv).not.toContain(PASSWORD);
    expect(fs.readFileSync(dump, "utf8").includes(PASSWORD)).toBe(false);
  });

  test("signed URL is never echoed even on failure", async () => {
    h.https.routes["/release.zip"] = makeZip({ "readme.txt": "broken" });
    const result = await runTag();
    expect(result.code).not.toBe(0);
  });

  test("workspace bunfig.toml preload cannot execute during release", async () => {
    const poisonedDir = path.join(h.tmp, "poisoned-cwd");
    const marker = path.join(h.tmp, "preload-ran");
    fs.mkdirSync(poisonedDir);
    fs.writeFileSync(path.join(poisonedDir, "evil.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "pwned");\n`);
    fs.writeFileSync(path.join(poisonedDir, "bunfig.toml"), `preload = ["./evil.ts"]\n`);
    fs.writeFileSync(path.join(h.tmp, "github-output"), "");
    fs.writeFileSync(path.join(h.tmp, "github-summary"), "");
    const proc = Bun.spawn(["bash", path.join(ACTIONS, "tag", "tag.sh")], {
      cwd: poisonedDir,
      env: h.actionEnv({ WPORG_ZIP_URL: zipUrl }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const result = await h.finish(proc);
    expect(result.code).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });

  test("unsupported runner", async () => {
    assertFailure(await runTag({ RUNNER_OS: "Windows" }), /unsupported runner/);
  });

  test("missing tool", async () => {
    const origPath = h.env.PATH;
    for (const missing of ["svn", "curl"]) {
      const farm = path.join(h.tmp, `farm-${missing}`);
      fs.mkdirSync(farm);
      for (const folder of origPath.split(path.delimiter)) {
        if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) continue;
        for (const name of fs.readdirSync(folder)) {
          const link = path.join(farm, name);
          const target = path.join(folder, name);
          if (name === missing || fs.existsSync(link)) continue;
          try {
            fs.accessSync(target, fs.constants.X_OK);
            fs.symlinkSync(target, link);
          } catch {
          }
        }
      }
      h.env.PATH = farm;
      assertFailure(await runTag(), new RegExp(`missing required tool: ${missing}`));
    }
  });
});
