import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../check-first-party-scan.mjs";
import { inert } from "../lib/scan-report.mjs";
import { CAPABILITIES_FILE_NAME, capabilityGrowth, compareVersions, diffBaselines, judgeReport, listFirstPartyPlugins, pinProblems, readBaselines, readCliPin, renderChangeSummary, safe } from "../lib/first-party-scan.mjs";

/**
 * The fake `graphrt` is a Node script with a `#!` line. Windows does not start such a file, so there it is started through node; a
 * path that is not a file is still started as it is, so the error of a missing binary stays the real one.
 */
const runFake = process.platform === "win32" ? (command, args, options) => (existsSync(command) ? spawnSync(process.execPath, [command, ...args], options) : spawnSync(command, args, options)) : undefined;

/**
 * A repository root with plugins, each with a `report.json` the fake `graphrt` prints (adding `baseline_compared` when it is given
 * `--baseline`, and reading nothing else), the pin file and optionally a baseline file.
 */
function withRepository({ plugins, pin = { version: "0.13.0", asset: "graphrt-x86_64-unknown-linux-musl.tar.gz", sha256: "a".repeat(64) }, baselines = null }, action) {
  const root = mkdtempSync(join(tmpdir(), "first-party-scan-"));
  try {
    for (const [name, report] of Object.entries(plugins)) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "graphrt-plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
      writeFileSync(join(root, name, "report.json"), JSON.stringify(report));
    }
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "plugin-scan-cli.json"), JSON.stringify(pin));
    if (baselines) writeFileSync(join(root, CAPABILITIES_FILE_NAME), JSON.stringify({ schema: 1, plugins: baselines }));
    const fake = join(root, "fake-graphrt.mjs");
    writeFileSync(fake, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const report = JSON.parse(readFileSync(args[2] + "/report.json", "utf8"));
if (args.includes("--baseline")) report.baseline_compared = true;
process.stdout.write(JSON.stringify(report));
process.exit(report.verdict === "reject" ? 1 : 0);
`);
    chmodSync(fake, 0o755);
    const logs = [];
    const outs = [];
    return action({ root, fake, logs, outs, run: (extra) => main(extra, { root, run: runFake, log: (line) => logs.push(line), out: (line) => outs.push(line) }) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const clean = (extra = {}) => ({ verdict: "clean", complete: true, findings: [], permissions_added: [], capabilities: { observed: ["net.http"], domains: ["a.example"] }, ...extra });
const finding = (code, className, file, line, message) => ({ code, class: className, file, line, message });

test("while no graphrt release has `plugin check`, the job is skipped with a clear notice and does not fail", () => {
  withRepository({ plugins: { a: clean() }, pin: { version: null, asset: "graphrt-x86_64-unknown-linux-musl.tar.gz", sha256: null } }, ({ run, outs }) => {
    assert.equal(run([]), 0);
    assert.match(outs.join("\n"), /::notice title=plugin scan skipped::graphrt has no release with `plugin check` yet/);
    assert.equal(run(["--print-pin"]), 0);
    assert.equal(outs.at(-1), "version=");
  });
});

test("with a pinned version and no binary the job fails: a job that does not scan guards nothing", () => {
  withRepository({ plugins: { a: clean() } }, ({ run, outs }) => {
    assert.equal(run([]), 1);
    assert.equal(run(["--print-pin"]), 0);
    assert.equal(outs.at(-1), "version=0.13.0");
  });
});

test("a plugin that matches its baseline passes; review findings are counted, not failed", () => {
  withRepository({ plugins: { a: clean({ findings: [finding("code.exec", "review", "a.mjs", 3, "m")], verdict: "review" }), b: clean() }, baselines: { a: {}, b: {} } }, ({ run, fake, logs }) => {
    assert.equal(run(["--graphrt", fake]), 0);
    assert.match(logs.at(-1), /2 plugins scanned, 0 failed, 1 findings of class review/);
  });
});

test("a block finding fails, with file and line and rule", () => {
  withRepository({ plugins: { a: clean({ verdict: "reject", findings: [finding("secret.aws", "block", "lib/x.mjs", 7, "an AWS key")] }) }, baselines: { a: {} } }, ({ run, fake, logs, outs }) => {
    assert.equal(run(["--graphrt", fake]), 1);
    assert.match(logs.join("\n"), /a: block secret\.aws at lib\/x\.mjs:7: an AWS key/);
    assert.match(outs.join("\n"), /::error title=a: plugin scan::block secret\.aws/);
  });
});

test("a plugin that gained a capability, domain, program or dependency fails until its baseline is rewritten", () => {
  const added = [{ group: "observed", item: "net.raw" }, { group: "domain", item: "evil.example" }, { group: "command", item: "ffmpeg" }, { group: "dependency", item: "left-pad" }];
  withRepository({ plugins: { a: clean({ permissions_added: added }) }, baselines: { a: {} } }, ({ run, fake, logs }) => {
    assert.equal(run(["--graphrt", fake]), 1);
    const text = logs.join("\n");
    for (const item of ["observed net.raw", "domain evil.example", "command ffmpeg", "dependency left-pad"]) assert.ok(text.includes(item), item);
    assert.match(text, /rewrite plugin-capabilities\.json in this pull request/);
  });
});

test("a plugin without a baseline fails, and so does a baseline of a plugin that is gone", () => {
  withRepository({ plugins: { a: clean(), b: clean() }, baselines: { a: {}, gone: {} } }, ({ run, fake, logs }) => {
    assert.equal(run(["--graphrt", fake]), 1);
    assert.match(logs.join("\n"), /b: it has no entry in plugin-capabilities\.json/);
    assert.match(logs.join("\n"), /gone: it has an entry in plugin-capabilities\.json but is not a plugin/);
  });
});

test("--write-baseline writes the capabilities of every plugin in order, and refuses when a plugin has a block finding", () => {
  withRepository({ plugins: { b: clean({ capabilities: { observed: ["fs.read"] } }), a: clean() } }, ({ run, fake, root }) => {
    assert.equal(run(["--graphrt", fake, "--write-baseline"]), 0);
    const written = JSON.parse(readFileSync(join(root, CAPABILITIES_FILE_NAME), "utf8"));
    assert.deepEqual(Object.keys(written.plugins), ["a", "b"]);
    assert.deepEqual(written.plugins.b, { observed: ["fs.read"] });
    assert.equal(run(["--graphrt", fake]), 0, "what was just written passes");
  });
  withRepository({ plugins: { a: clean({ verdict: "reject", findings: [finding("file.binary", "block", "x.node", null, "a binary")] }) } }, ({ run, fake, root, logs }) => {
    assert.equal(run(["--graphrt", fake, "--write-baseline"]), 1);
    assert.throws(() => readFileSync(join(root, CAPABILITIES_FILE_NAME)), /ENOENT/);
    assert.match(logs.join("\n"), /was not written/);
  });
});

test("a graphrt that cannot run or prints no report is a failure of that plugin, not a pass", () => {
  withRepository({ plugins: { a: clean() }, baselines: { a: {} } }, ({ run, logs, root }) => {
    assert.equal(run(["--graphrt", join(root, "does-not-exist")]), 1);
    assert.match(logs.join("\n"), /a: graphrt did not run/);
  });
  withRepository({ plugins: { a: clean() }, baselines: { a: {} } }, ({ run, root, logs }) => {
    const broken = join(root, "broken.mjs");
    writeFileSync(broken, "#!/usr/bin/env node\nconsole.log('not json');\n");
    chmodSync(broken, 0o755);
    assert.equal(run(["--graphrt", broken]), 1);
    assert.match(logs.join("\n"), /did not print a JSON report/);
  });
});

test("text of a plugin reaches the log as one printable line", () => {
  assert.equal(safe("a\nb‮c​d"), "a b c d");
  assert.equal(safe("x".repeat(500), 10), "xxxxxxxxxx…");
  const judged = judgeReport({ verdict: "reject", findings: [finding("c\nd", "block", "f\n::error::x", 1, "m\n::add-mask::y")] }, { hasBaseline: true });
  assert.ok(judged.problems.every((problem) => !problem.includes("\n")));
});

test("plugins are the directories with a manifest, and the pin file has to be well formed", () => {
  withRepository({ plugins: { b: clean(), a: clean() } }, ({ root }) => {
    assert.deepEqual(listFirstPartyPlugins(root), ["a", "b"]);
    for (const bad of [{ version: "latest", asset: "x.tar.gz", sha256: "a".repeat(64) }, { version: "0.13.0", asset: "x.tar.gz", sha256: null }, { version: null, asset: "../x", sha256: null }]) {
      writeFileSync(join(root, "plugin-scan-cli.json"), JSON.stringify(bad));
      assert.throws(() => readCliPin(root));
    }
  });
});

test("the repository's own pin file is well formed, and when it pins a version the baseline file exists and covers every plugin", () => {
  const root = join(import.meta.dirname, "..", "..");
  const pin = readCliPin(root);
  if (pin.version === null) return;
  const baselines = readBaselines(root);
  assert.deepEqual(Object.keys(baselines.plugins).sort(), listFirstPartyPlugins(root));
});

const PIN = (version, sha = "a".repeat(64), asset = "graphrt-x86_64-unknown-linux-musl.tar.gz") => ({ version, asset, sha256: version === null ? null : sha });

test("once the base pins a release, a change cannot take the pin back: not to null, not to an older release, not to another hash of the same version", () => {
  assert.deepEqual(pinProblems(null, PIN(null)), [], "nothing is held while the base has no pin");
  assert.deepEqual(pinProblems(PIN(null), PIN("0.13.0")), [], "pinning for the first time");
  assert.deepEqual(pinProblems(PIN("0.13.0"), PIN("0.13.0")), []);
  assert.deepEqual(pinProblems(PIN("0.13.0"), PIN("0.14.0", "b".repeat(64))), [], "a newer release is a normal change");
  assert.match(pinProblems(PIN("0.13.0"), PIN(null))[0], /removes the pin/);
  assert.match(pinProblems(PIN("0.13.0"), PIN("0.12.9"))[0], /lowers/);
  assert.match(pinProblems(PIN("0.13.0"), PIN("0.9.0"))[0], /lowers/, "versions are numbers, not text: 0.9.0 is older than 0.13.0");
  assert.match(pinProblems(PIN("0.13.0"), PIN("0.13.0", "b".repeat(64)))[0], /without a new version/);
  assert.match(pinProblems(PIN("0.13.0"), PIN("0.13.0", "a".repeat(64), "graphrt-other.tar.gz"))[0], /without a new version/);
  assert.equal(compareVersions("0.13.0", "0.9.0"), 1);
});

test("the job holds the pin against the base of the pull request (--base-dir), and skips only while the base has none", () => {
  const withBase = (basePin, currentPin, action) => withRepository({ plugins: { a: clean() }, pin: currentPin, baselines: { a: {} } }, ({ root, ...rest }) => {
    const base = join(root, "base");
    mkdirSync(base);
    if (basePin) writeFileSync(join(base, "plugin-scan-cli.json"), JSON.stringify(basePin));
    return action({ root, base, ...rest });
  });
  withBase(PIN("0.13.0"), PIN(null), ({ run, base, outs }) => {
    assert.equal(run(["--base-dir", base]), 1, "the pin set back to null does not make the job skip itself");
    assert.match(outs.join("\n"), /::error title=the pin of the graphrt CLI::.*removes the pin/);
  });
  withBase(PIN("0.13.0"), PIN("0.12.0"), ({ run, base }) => assert.equal(run(["--base-dir", base]), 1));
  withBase(null, PIN(null), ({ run, base, outs }) => {
    assert.equal(run(["--base-dir", base]), 0);
    assert.match(outs.join("\n"), /plugin scan skipped/);
  });
  withBase(PIN(null), PIN(null), ({ run, base }) => assert.equal(run(["--base-dir", base]), 0));
  withBase(PIN("0.13.0"), PIN("0.13.0"), ({ run, base, fake }) => assert.equal(run(["--base-dir", base, "--graphrt", fake]), 0));
});

test("what a plugin can do now that it could not: capabilities, domains, programs, dependencies, permissions, how it starts", () => {
  const before = { observed: ["net.http"], domains: ["a.example"], commands: [], manifest: { network: false, secrets: false, env: ["A"], files: [] }, dependencies: { direct: { zod: "3" }, install_scripts: [], bins: [] }, exec: { runtime: "process", command: "node", args: ["a.mjs"] } };
  const after = { observed: ["net.http", "net.raw"], domains: ["b.example"], commands: ["ffmpeg"], manifest: { network: true, secrets: true, env: ["A", "B"], files: ["read"] }, dependencies: { direct: { zod: "3", "left-pad": "1" }, install_scripts: ["x"], bins: [] }, exec: { runtime: "process", command: "sh", args: ["a.mjs"] } };
  const growth = capabilityGrowth(before, after);
  const text = growth.added.map(([group, item]) => `${group}:${item}`);
  for (const expected of ["capability:net.raw", "domain:b.example", "program:ffmpeg", "permission:network", "permission:secrets", "permission:env B", "permission:files read", "dependency:left-pad@1", "dependency:x (install script)", "start:command node -> sh"]) assert.ok(text.includes(expected), expected);
  assert.equal(growth.lost, 1, "a.example is gone");
  assert.deepEqual(capabilityGrowth(after, after), { added: [], lost: 0 });
});

test("a change to the baseline is marked in the job summary, with the plugins that can do more, and the text of the change is inert", () => {
  withRepository({ plugins: { a: clean(), b: clean() }, baselines: { a: { observed: ["net.http", "x"], domains: ["[click](https://evil.example) @owner"] }, b: {} } }, ({ root, run, outs, fake }) => {
    const base = join(root, "base");
    mkdirSync(base);
    writeFileSync(join(base, "plugin-capabilities.json"), JSON.stringify({ schema: 1, plugins: { a: { observed: ["net.http"] }, b: {}, gone: { observed: [] } } }));
    writeFileSync(join(base, "plugin-scan-cli.json"), JSON.stringify(PIN(null)));
    const summary = join(root, "summary.md");
    run(["--base-dir", base, "--summary-file", summary]);
    assert.match(outs.join("\n"), /::warning title=the scan baseline changes::2 plugin entries/);
    const text = readFileSync(summary, "utf8");
    assert.match(text, /### `a` \(changed\)/);
    assert.match(text, /- capability: `x`/);
    assert.match(text, /- domain: `\[click\]\(https:\/\/evil\.example\) @owner`/, "inside a code span");
    assert.match(text, /Entries removed: `gone`/);
    assert.doesNotMatch(text, /### `b`/, "b did not change");
    // Nothing changed: no summary, no warning.
    outs.length = 0;
    writeFileSync(join(base, "plugin-capabilities.json"), readFileSync(join(root, "plugin-capabilities.json")));
    writeFileSync(join(base, "plugin-scan-cli.json"), readFileSync(join(root, "plugin-scan-cli.json")));
    rmSync(summary);
    run(["--base-dir", base, "--summary-file", summary]);
    assert.ok(!existsSync(summary));
    assert.doesNotMatch(outs.join("\n"), /baseline changes/);
  });
  const rendered = renderChangeSummary({ diff: diffBaselines({ plugins: {} }, { plugins: { x: { observed: ["fs.read"] } } }), pinChange: "none -> 0.13.0 aaaaaaaaaaaa", inert });
  assert.match(rendered, /The pinned graphrt: `none -> 0\.13\.0 aaaaaaaaaaaa`/);
  assert.match(rendered, /### `x` \(new\)/);
});
