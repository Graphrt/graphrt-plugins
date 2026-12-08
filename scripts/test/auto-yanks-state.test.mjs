import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_YANKS_PATH, SUPPRESSIONS_FILE_NAME } from "../lib/auto-yanks.mjs";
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

test("the file the repository ships is empty, so the release behaves as before: the state, the head and the catalog filters are the same bytes", () => {
  const shipped = JSON.parse(readFileSync(AUTO_YANKS_PATH, "utf8"));
  assert.deepEqual(shipped.plugins, {});
  assert.equal(shipped.schema, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(REPO_ROOT, SUPPRESSIONS_FILE_NAME), "utf8")).suppressions, []);
  const merged = readMarketplaceState();
  const withoutAuto = readMarketplaceState(join(REPO_ROOT, "marketplace-state.json"), null);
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
