import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_YANKS_PATH, SUPPRESSIONS_FILE_NAME, checkAutoYanks } from "../lib/auto-yanks.mjs";
import { listFirstPartyPlugins } from "../lib/first-party-scan.mjs";
import { renderHead } from "../lib/marketplace.mjs";
import { applyMarketplaceState, findStateShapeProblems, namesMovedByState, readMarketplaceState, withholdMalwareFromCommunity, withholdYankedFromStaticCatalog } from "../lib/marketplace-state.mjs";
import { REPO_ROOT } from "../plugins.mjs";

const REASON = "security:malware: osv MAL-2026-1 in bad-pkg@1.0.0";

function head(entries) {
  return { schema: "graphrt.head/1", seq: 3, generated_at: "x", expires_at: "y", plugins: entries, skills: {} };
}
const entry = (versions, stable, beta = null) => ({ stable, beta, statements: Object.fromEntries(versions.map((version) => [version, `sha-${version}`])), yanked: {}, deprecated: null });

function withFiles(state, auto, action) {
  const directory = mkdtempSync(join(tmpdir(), "auto-yanks-state-"));
  const quietLog = [];
  const savedError = console.error;
  console.error = (line) => quietLog.push(line);
  try {
    writeFileSync(join(directory, "state.json"), JSON.stringify(state));
    if (auto !== undefined) writeFileSync(join(directory, "auto.json"), typeof auto === "string" ? auto : JSON.stringify(auto));
    return action({ state: join(directory, "state.json"), auto: join(directory, "auto.json"), log: quietLog });
  } finally {
    console.error = savedError;
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the file the repository ships is well formed: every entry in it is one the release reads", () => {
  // Not "empty": the automatic path adds to it, and its pull request has to pass this test.
  const shipped = JSON.parse(readFileSync(AUTO_YANKS_PATH, "utf8"));
  assert.equal(shipped.schema, 1);
  assert.deepEqual(checkAutoYanks(shipped, { officialNames: new Set(listFirstPartyPlugins(REPO_ROOT)) }).ignored, []);
  assert.ok(Array.isArray(JSON.parse(readFileSync(join(REPO_ROOT, SUPPRESSIONS_FILE_NAME), "utf8")).suppressions));
});

test("with an empty file the release behaves as before: the state, the head and the catalog filters are the same bytes", () => {
  withFiles({ plugins: {} }, { schema: 1, plugins: {} }, ({ auto }) => {
    const humanState = join(REPO_ROOT, "marketplace-state.json");
    const merged = readMarketplaceState(humanState, auto);
    const withoutAuto = readMarketplaceState(humanState, null);
    assert.deepEqual(merged, withoutAuto);
    assert.equal(merged.autoYanked, undefined, "the state object does not even gain a key");
    assert.equal(JSON.stringify(merged), JSON.stringify(withoutAuto));
    // A head that pins what the repository's own state names, as the real one does.
    const published = head(Object.fromEntries(Object.entries(merged.plugins).map(([name, state]) => [name, entry([...Object.keys(state.yanked ?? {}), "99.0.0"], "99.0.0")])));
    const bytesOf = (state) => renderHead(applyMarketplaceState(published, state)).bytes;
    assert.ok(bytesOf(merged).length > 1000);
    assert.equal(Buffer.compare(bytesOf(merged), bytesOf(withoutAuto)), 0, "the head is the same bytes");
    assert.deepEqual(namesMovedByState(merged), namesMovedByState(withoutAuto));
    const entries = [{ catalogEntry: { name: "todoist", version: "0.2.1-beta.1", source: "official" } }, { catalogEntry: { name: "acme-crm", version: "1.0.0", source: "community" } }];
    assert.deepEqual(withholdYankedFromStaticCatalog(entries, merged, "community"), withholdYankedFromStaticCatalog(entries, withoutAuto, "community"));
    const communityListed = withholdMalwareFromCommunity([entries[1]], merged);
    assert.deepEqual(communityListed, { kept: [entries[1]], withheld: [] });
    assert.equal(communityListed.kept[0], entries[1], "the same objects: nothing is copied");
  });
});

test("an automatic yank is merged into the yanks, and a person's reason for the same version wins", () => {
  withFiles({ plugins: { acme: { yanked: { "1.1.0": "security:other: a person says so" } } } }, { schema: 1, plugins: { acme: { "1.0.0": REASON, "1.1.0": REASON }, beta: { "2.0.0": REASON } } }, ({ state, auto }) => {
    const merged = readMarketplaceState(state, auto);
    assert.equal(merged.plugins.acme.yanked["1.0.0"], REASON);
    assert.equal(merged.plugins.acme.yanked["1.1.0"], "security:other: a person says so");
    assert.equal(merged.plugins.beta.yanked["2.0.0"], REASON);
    assert.deepEqual(Object.keys(merged.autoYanked), ["acme", "beta"]);
    assert.deepEqual([...namesMovedByState(merged)].sort(), ["plugin/acme", "plugin/beta"]);
    const applied = applyMarketplaceState(head({ acme: entry(["1.0.0", "1.1.0", "1.2.0"], "1.2.0"), beta: entry(["2.0.0", "2.1.0"], "2.1.0") }), merged);
    assert.equal(applied.plugins.acme.yanked["1.0.0"], REASON);
    assert.equal(applied.plugins.beta.yanked["2.0.0"], REASON);
    assert.equal(applied.plugins.acme.stable, "1.2.0");
  });
});

test("an automatic entry that is not well formed is ignored with an error, not thrown on, and the rest still applies", () => {
  withFiles({ plugins: {} }, { schema: 1, plugins: { good: { "1.0.0": REASON }, bad: { "1.0.0": "a free text reason" }, "Bad Name": { "1.0.0": REASON }, worse: { "x": REASON }, ok: { "1.0.0": `${REASON} and `+"`x`" } } }, ({ state, auto, log }) => {
    const merged = readMarketplaceState(state, auto);
    assert.deepEqual(Object.keys(merged.plugins), ["good"]);
    assert.equal(log.length, 4);
    for (const text of ["not JSON {", "[]", '{"schema": 9, "plugins": {}}', ""]) {
      writeFileSync(auto, text);
      const ignoredWhole = readMarketplaceState(state, auto);
      assert.deepEqual(ignoredWhole, { plugins: {}, skills: {} }, JSON.stringify(text));
    }
    assert.deepEqual(readMarketplaceState(state, "/nonexistent/auto.json"), { plugins: {}, skills: {} });
  });
});

test("an automatic yank for a plugin or a version the head does not pin is dropped with an error, so the head is still signed; a person's is still an error", () => {
  withFiles({ plugins: {} }, { schema: 1, plugins: { acme: { "9.9.9": REASON }, ghost: { "1.0.0": REASON } } }, ({ state, auto, log }) => {
    const merged = readMarketplaceState(state, auto);
    const applied = applyMarketplaceState(head({ acme: entry(["1.0.0"], "1.0.0") }), merged);
    assert.deepEqual(applied.plugins.acme.yanked, {});
    assert.equal(applied.plugins.ghost, undefined);
    assert.ok(log.some((line) => /acme@9\.9\.9 names a version the head does not pin/.test(line)));
    assert.ok(log.some((line) => /ghost@1\.0\.0/.test(line)));
  });
  withFiles({ plugins: { acme: { yanked: { "9.9.9": "gone" } } } }, { schema: 1, plugins: {} }, ({ state, auto }) => {
    assert.throws(() => applyMarketplaceState(head({ acme: entry(["1.0.0"], "1.0.0") }), readMarketplaceState(state, auto)), /9\.9\.9 is not published/);
  });
  // A version the head pins is yanked, and the pointer moves, as for a person's yank.
  withFiles({ plugins: {} }, { schema: 1, plugins: { acme: { "1.1.0": REASON } } }, ({ state, auto }) => {
    const applied = applyMarketplaceState(head({ acme: entry(["1.0.0", "1.1.0"], "1.1.0") }), readMarketplaceState(state, auto));
    assert.equal(applied.plugins.acme.stable, "1.0.0");
  });
});

test("the grammar of a security reason is enforced where the state is read, in the file a person edits", () => {
  const problems = (reason) => findStateShapeProblems({ plugins: { a: { yanked: { "1.0.0": reason } } } });
  assert.deepEqual(problems("security:malware: osv MAL-1 in a@1.0.0"), []);
  assert.deepEqual(problems("security:other: a prominent warning"), []);
  assert.deepEqual(problems("an ordinary reason"), []);
  assert.deepEqual(problems("not security: really"), []);
  for (const bad of ["security:", "security:malware:", "security:vuln: x", "security: x", "security:malware:x"]) assert.equal(problems(bad).length, 1, bad);
  withFiles({ plugins: { a: { yanked: { "1.0.0": "security:oops: x" } } } }, undefined, ({ state }) => assert.throws(() => readMarketplaceState(state, null), /has to start with `security:malware: `/));
});

test("a community version yanked as malware is not in the static catalog, one with an ordinary yank is, and so is a first-party one the old filter handles", () => {
  const community = (name, version) => ({ catalogEntry: { name, version, source: "community" } });
  const state = { plugins: { acme: { yanked: { "1.0.0": REASON, "1.1.0": "an ordinary reason", "1.2.0": "security:other: only a warning" } } } };
  const listed = withholdMalwareFromCommunity([community("acme", "1.0.0"), community("acme", "1.1.0"), community("acme", "1.2.0"), community("acme", "2.0.0"), community("other", "1.0.0")], state);
  assert.deepEqual(listed.withheld, ["acme@1.0.0"]);
  assert.deepEqual(listed.kept.map((item) => `${item.catalogEntry.name}@${item.catalogEntry.version}`), ["acme@1.1.0", "acme@1.2.0", "acme@2.0.0", "other@1.0.0"]);
  // The first-party filter still leaves community entries alone (that is why the second one exists).
  assert.equal(withholdYankedFromStaticCatalog([community("acme", "1.0.0")], state, "community").kept.length, 1);
  // The same through the file of the automatic path.
  withFiles({ plugins: {} }, { schema: 1, plugins: { acme: { "1.0.0": REASON } } }, ({ state: statePath, auto }) => {
    assert.deepEqual(withholdMalwareFromCommunity([community("acme", "1.0.0")], readMarketplaceState(statePath, auto)).withheld, ["acme@1.0.0"]);
  });
});

// ---- the review of PR 204: an automatic entry can never stop the signing ----

test("a person's pin on a version the automatic path yanked as malware: the yank wins, the pin is let go with an error, the head is signed; a person's own yank on a pinned version is still an error", () => {
  for (const channel of ["stable", "beta"]) {
    const version = channel === "stable" ? "1.0.0" : "1.1.0-beta.1";
    withFiles({ plugins: { acme: { [channel]: version } } }, { schema: 1, plugins: { acme: { [version]: REASON } } }, ({ state, auto, log }) => {
      const published = head({ acme: entry(["1.0.0", "1.1.0", "1.1.0-beta.1", "1.2.0-beta.1"], "1.1.0", "1.2.0-beta.1") });
      const applied = applyMarketplaceState(published, readMarketplaceState(state, auto));
      assert.equal(applied.plugins.acme.yanked[version], REASON);
      assert.notEqual(applied.plugins.acme[channel], version, `${channel} does not stay on the yanked version`);
      assert.ok(log.some((line) => /pin .* is yanked as malware by the automatic path/.test(line)), channel);
    });
  }
  // The pointer moves to the newest version of the channel that is not yanked, or to nothing.
  withFiles({ plugins: { acme: { stable: "1.1.0" } } }, { schema: 1, plugins: { acme: { "1.1.0": REASON, "1.0.0": REASON } } }, ({ state, auto }) => {
    assert.equal(applyMarketplaceState(head({ acme: entry(["1.0.0", "1.1.0"], "1.1.0") }), readMarketplaceState(state, auto)).plugins.acme.stable, null);
  });
  // A person's own yank on the pinned version still throws: the conflict is visible in that pull request.
  withFiles({ plugins: { acme: { stable: "1.0.0", yanked: { "1.0.0": "a person says so" } } } }, { schema: 1, plugins: {} }, ({ state, auto }) => {
    assert.throws(() => applyMarketplaceState(head({ acme: entry(["1.0.0"], "1.0.0") }), readMarketplaceState(state, auto)), /1\.0\.0 is yanked/);
  });
  // The person and the automatic path both yank the same version: the person's reason is kept, and so a pin on it is the person's conflict.
  withFiles({ plugins: { acme: { stable: "1.0.0", yanked: { "1.0.0": "a person says so" } } } }, { schema: 1, plugins: { acme: { "1.0.0": REASON } } }, ({ state, auto }) => {
    assert.throws(() => applyMarketplaceState(head({ acme: entry(["1.0.0"], "1.0.0") }), readMarketplaceState(state, auto)), /1\.0\.0 is yanked/);
  });
});

test("whatever the automatic file says, the head is signed: a generated mix of names, versions, reasons and human pins never throws", () => {
  let seed = 20261208;
  const random = (count) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % count;
  };
  const pick = (list) => list[random(list.length)];
  const names = ["acme", "beta", "gamma", "ghost", "constructor", "__proto__", "toString", "hasOwnProperty", "Bad Name", "", "official-plugin", "x".repeat(80)];
  const versions = ["1.0.0", "1.1.0", "2.0.0-beta.1", "9.9.9", "not-a-version", "", "1.0", "constructor", "__proto__"];
  const reasons = [REASON, `${REASON} (+3 more)`, "free text", "", null, 5, [], {}, "security:malware: osv MAL-1 in a@1.0.0\nsecond line", `${REASON} and more`];
  const published = head({ acme: entry(["1.0.0", "1.1.0", "2.0.0-beta.1"], "1.1.0", "2.0.0-beta.1"), beta: entry(["1.0.0", "2.0.0"], "2.0.0"), "official-plugin": entry(["1.0.0", "2.0.0"], "2.0.0") });
  let yankedSomething = 0;
  for (let round = 0; round < 3000; round += 1) {
    const plugins = {};
    for (let index = 0; index < 1 + random(6); index += 1) {
      const name = pick(names);
      // Own properties only (a name such as `constructor` or `__proto__` is a key like any other, as in JSON.parse).
      if (!Object.hasOwn(plugins, name)) Object.defineProperty(plugins, name, { value: {}, enumerable: true, writable: true, configurable: true });
      const entryOf = plugins[name];
      entryOf[pick(versions)] = pick(reasons);
      if (random(4) === 0) entryOf[pick(versions)] = pick(reasons);
    }
    const autoFile = pick([{ schema: 1, plugins }, { schema: 1, plugins }, { schema: 1, plugins }, { schema: 2, plugins }, { plugins }, [], "text", null]);
    // A human state that is valid and has pins, a deprecation and yanks of its own on other versions.
    const human = pick([
      { plugins: {} },
      { plugins: { acme: { stable: "1.0.0" } } },
      { plugins: { acme: { stable: "1.1.0", beta: "2.0.0-beta.1" }, beta: { stable: "1.0.0" } } },
      { plugins: { acme: { yanked: { "1.0.0": "a person says so" }, deprecated: "use beta" }, beta: { beta: null } } },
      { plugins: { "official-plugin": { stable: "1.0.0" } } },
    ]);
    withFiles(human, autoFile === null ? undefined : typeof autoFile === "string" ? autoFile : JSON.stringify(autoFile), ({ state, auto }) => {
      const merged = readMarketplaceState(state, auto, new Set(["official-plugin"]));
      const applied = applyMarketplaceState(published, merged);
      for (const name of ["acme", "beta"]) {
        for (const channel of ["stable", "beta"]) {
          const pointer = applied.plugins[name][channel];
          assert.ok(pointer === null || !applied.plugins[name].yanked[pointer], `${name} ${channel} points at the yanked ${pointer}`);
        }
      }
      assert.deepEqual(applied.plugins["official-plugin"].yanked, {}, "a first-party plugin is never yanked by the automatic file");
      yankedSomething += Object.values(applied.plugins).filter((item) => Object.values(item.yanked).some((reason) => reason === REASON)).length;
    });
  }
  assert.ok(yankedSomething > 100, "the generated files did yank, so the property was tried on real yanks");
  assert.equal(Object.hasOwn(Object, "1.0.0"), false, "a name such as constructor never writes a property on a global object");
  assert.equal(Object.hasOwn(Object.prototype, "1.0.0"), false);
});

test("the reader takes at most 1000 entries and summarises what it ignores; a byte order mark is dropped; a first-party name is refused", () => {
  const many = Object.fromEntries(Array.from({ length: 1500 }, (_, index) => [`p${index}`, { "1.0.0": REASON }]));
  withFiles({ plugins: {} }, { schema: 1, plugins: many }, ({ state, auto, log }) => {
    const merged = readMarketplaceState(state, auto, new Set());
    assert.equal(Object.keys(merged.plugins).length, 1000);
    assert.ok(log.length <= 7, `${log.length} lines, not one per ignored entry`);
    assert.ok(log.some((line) => /500 more entries ignored|more than 1000 entries/.test(line)));
  });
  withFiles({ plugins: {} }, `﻿${JSON.stringify({ schema: 1, plugins: { acme: { "1.0.0": REASON }, official: { "1.0.0": REASON } } })}`, ({ state, auto, log }) => {
    const merged = readMarketplaceState(state, auto, new Set(["official"]));
    assert.deepEqual(Object.keys(merged.plugins), ["acme"]);
    assert.ok(log.some((line) => /official is a first-party plugin/.test(line)));
  });
  // The real reader, with the repository's own plugin names, refuses a first-party name too.
  withFiles({ plugins: {} }, { schema: 1, plugins: { todoist: { "0.2.0": REASON } } }, ({ state, auto }) => {
    assert.equal(readMarketplaceState(state, auto).plugins.todoist, undefined);
  });
});
