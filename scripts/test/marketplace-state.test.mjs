import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMarketplaceState, findStateShapeProblems, namesMovedByState, readMarketplaceState } from "../lib/marketplace-state.mjs";

function head(entries) {
  return { schema: "graphrt.head/1", seq: 3, generated_at: "x", expires_at: "y", plugins: entries, skills: {} };
}

function entry(versions, stable, beta = null) {
  return { stable, beta, statements: Object.fromEntries(versions.map((version) => [version, `sha-${version}`])), yanked: {}, deprecated: null };
}

test("the repo's marketplace-state.json is valid", () => {
  assert.doesNotThrow(() => readMarketplaceState());
});

test("a missing file is an empty state", () => {
  assert.deepEqual(readMarketplaceState("/nonexistent/marketplace-state.json"), { plugins: {}, skills: {} });
});

test("shape problems are all listed", () => {
  const problems = findStateShapeProblems({
    extra: 1,
    plugins: { "Bad Name": {}, a: { yanked: { "1.0": "x", "1.0.0": "" }, deprecated: 5, stable: "2.0.0-beta.1", colour: "red" } },
  });
  assert.equal(problems.length, 7, problems.join("\n"));
  assert.deepEqual(findStateShapeProblems({ plugins: { a: { yanked: { "1.0.0": "broken" }, deprecated: "use b", stable: "1.0.0", beta: "2.0.0-rc.1" } } }), []);
  const directory = mkdtempSync(join(tmpdir(), "state-test-"));
  try {
    writeFileSync(join(directory, "state.json"), JSON.stringify({ plugins: { a: { yanked: "all" } } }));
    assert.throws(() => readMarketplaceState(join(directory, "state.json")), /must map versions to reasons/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a yanked stable pointer moves to the newest stable version that is not yanked", () => {
  const applied = applyMarketplaceState(head({ a: entry(["1.0.0", "1.1.0", "2.0.0-beta.1"], "1.1.0", "2.0.0-beta.1") }), {
    plugins: { a: { yanked: { "1.1.0": "data loss" }, deprecated: "use b" } },
  });
  assert.equal(applied.plugins.a.stable, "1.0.0");
  assert.equal(applied.plugins.a.beta, "2.0.0-beta.1");
  assert.deepEqual(applied.plugins.a.yanked, { "1.1.0": "data loss" });
  assert.equal(applied.plugins.a.deprecated, "use b");
});

test("every version yanked leaves no pointer; an override pins an earlier version", () => {
  const all = applyMarketplaceState(head({ a: entry(["1.0.0"], "1.0.0") }), { plugins: { a: { yanked: { "1.0.0": "x" } } } });
  assert.equal(all.plugins.a.stable, null);
  const pinned = applyMarketplaceState(head({ a: entry(["1.0.0", "1.1.0"], "1.1.0") }), { plugins: { a: { stable: "1.0.0" } } });
  assert.equal(pinned.plugins.a.stable, "1.0.0");
});

test("a beta not newer than stable is dropped, so clients fall back to stable", () => {
  const applied = applyMarketplaceState(head({ a: entry(["1.0.0-beta.1", "1.0.0"], "1.0.0", "1.0.0-beta.1") }), { plugins: {}, skills: {} });
  assert.equal(applied.plugins.a.beta, null);
});

test("names without a state entry lose old yanks; the state cannot name what is not published", () => {
  const withOldYank = head({ a: { ...entry(["1.0.0"], "1.0.0"), yanked: { "1.0.0": "old" }, deprecated: "old" } });
  const applied = applyMarketplaceState(withOldYank, { plugins: {}, skills: {} });
  assert.deepEqual(applied.plugins.a.yanked, {});
  assert.equal(applied.plugins.a.deprecated, null);
  assert.throws(() => applyMarketplaceState(head({ a: entry(["1.0.0"], "1.0.0") }), { plugins: { b: {} } }), /plugins\.b: not in the marketplace/);
  assert.throws(() => applyMarketplaceState(head({ a: entry(["1.0.0"], "1.0.0") }), { plugins: { a: { yanked: { "9.9.9": "x" } } } }), /9\.9\.9 is not published/);
  assert.throws(() => applyMarketplaceState(head({ a: entry(["1.0.0"], "1.0.0") }), { plugins: { a: { yanked: { "1.0.0": "x" }, stable: "1.0.0" } } }), /1\.0\.0 is yanked/);
});

test("names whose pointers the state moves are known", () => {
  const moved = namesMovedByState({ plugins: { a: { yanked: { "1.0.0": "x" } }, b: { deprecated: "y" }, c: { beta: "2.0.0-rc.1" } }, skills: {} });
  assert.deepEqual([...moved].sort(), ["plugin/a", "plugin/c"]);
});

test("yanked official versions are left out of the static catalog, community ones and other versions are not", async () => {
  const { withholdYankedFromStaticCatalog } = await import("../lib/marketplace-state.mjs");
  const entry = (name, version, source = "official") => ({ catalogEntry: { name, version, source } });
  const state = { plugins: { a: { yanked: { "0.2.1": "held back" } }, c: { yanked: { "1.0.0": "x" } } } };
  const { kept, withheld } = withholdYankedFromStaticCatalog([entry("a", "0.2.1"), entry("a", "0.2.2"), entry("b", "1.0.0"), entry("c", "1.0.0", "community")], state, "community");
  assert.deepEqual(withheld, ["a@0.2.1"]);
  assert.deepEqual(kept.map(({ catalogEntry }) => `${catalogEntry.name}@${catalogEntry.version}`), ["a@0.2.2", "b@1.0.0", "c@1.0.0"]);
  assert.deepEqual(withholdYankedFromStaticCatalog([entry("a", "0.2.1")], { plugins: {} }).withheld, []);
});
