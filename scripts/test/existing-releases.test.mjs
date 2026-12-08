// F1: a GitHub release that already exists is listed in the signed catalog only when it is this run's build or already in the signed catalog.
import assert from "node:assert/strict";
import test from "node:test";
import { createExistingReleaseGuard } from "../lib/existing-releases.mjs";
import { droppedSignedEntries, existingReleaseVerdict, signedShaIndex, signedVersionOf } from "../lib/signed-catalog.mjs";

const sha = (letter) => letter.repeat(64);
const catalog = signedShaIndex({
  plugins: [
    { name: "alpha", version: "1.0.0", sha256: sha("a") },
    { name: "duck", version: "2.0.0", sha256: sha("d"), platforms: { "linux-x64": { sha256: sha("1") }, "linux-arm64": { sha256: sha("2") } } },
  ],
  skills: [{ name: "polite", version: "1.0.0", sha256: sha("5") }],
});
const artifact = (name, letter) => [{ tarballName: `${name}.tar.gz`, sha256: sha(letter) }];

test("the signed index lists the tarball of each plugin and skill, and the platforms' of a native plugin, and never throws", () => {
  assert.deepEqual([...catalog.plugins.get("duck").shas].sort(), [sha("1"), sha("2"), sha("d")].sort());
  assert.equal(catalog.skills.get("polite").version, "1.0.0");
  assert.equal(signedVersionOf(catalog, "plugin", "alpha").version, "1.0.0");
  assert.equal(signedVersionOf(catalog, "skill", "polite").version, "1.0.0");
  assert.equal(signedVersionOf(catalog, "plugin", "nothing"), null);
  for (const bad of [null, undefined, "x", 7, [], {}, { plugins: "x" }, { plugins: [null, 1, "x", { name: 1 }, { name: "a" }, { name: "a", version: "1", sha256: "short" }] }]) {
    const index = signedShaIndex(bad);
    assert.ok(index.plugins instanceof Map && index.skills instanceof Map);
    assert.equal([...index.plugins.values()].every(({ shas }) => shas.size === 0), true);
  }
});

test("an existing release is listed when it is this run's build, or when the signed catalog lists that version with those bytes, and in no other case", () => {
  const verdict = (overrides) => existingReleaseVerdict({ kind: "plugin", name: "alpha", version: "1.0.0", artifacts: artifact("alpha", "a"), local: null, signed: catalog, ...overrides });
  assert.deepEqual(verdict({}), { ok: true, via: "signed" }, "already signed");
  assert.deepEqual(verdict({ artifacts: artifact("alpha", "f"), local: { "alpha.tar.gz": sha("f") }, signed: null }), { ok: true, via: "build" }, "this run's build, no catalog needed");
  assert.deepEqual(verdict({ artifacts: artifact("alpha", "f"), local: { "alpha.tar.gz": sha("f") } }), { ok: true, via: "build" });
  const refused = {
    "a forged release for the next version": verdict({ version: "1.1.0", artifacts: artifact("alpha", "f") }),
    "the signed version with other bytes": verdict({ artifacts: artifact("alpha", "f") }),
    "bytes that differ from the build and were never signed": verdict({ version: "1.1.0", artifacts: artifact("alpha", "f"), local: { "alpha.tar.gz": sha("b") } }),
    "bytes signed for another version": verdict({ version: "0.9.0" }),
    "a plugin that was never signed": verdict({ name: "other", artifacts: artifact("other", "a") }),
    "no catalog yet and no build": verdict({ signed: null }),
    "a release without a tarball": verdict({ artifacts: [] }),
    "one tarball signed and one forged": verdict({ name: "duck", version: "2.0.0", artifacts: [{ tarballName: "d1", sha256: sha("1") }, { tarballName: "d2", sha256: sha("f") }] }),
    "a build that covers only one of two tarballs": verdict({ name: "duck", version: "2.0.0", artifacts: [{ tarballName: "d1", sha256: sha("9") }, { tarballName: "d2", sha256: sha("8") }], local: { d1: sha("9") }, signed: null }),
    "a skill checked as a plugin": verdict({ name: "polite", artifacts: artifact("polite", "5") }),
  };
  for (const [name, result] of Object.entries(refused)) {
    assert.equal(result.ok, false, name);
    assert.match(result.why, /existing GitHub release/, name);
  }
  assert.equal(verdict({ name: "duck", version: "2.0.0", artifacts: [{ tarballName: "d1", sha256: sha("1") }, { tarballName: "d2", sha256: sha("2") }, { tarballName: "d3", sha256: sha("d") }] }).ok, true, "every platform tarball is signed");
  assert.equal(existingReleaseVerdict({ kind: "skill", name: "polite", version: "1.0.0", artifacts: artifact("polite", "5"), local: null, signed: catalog }).ok, true);
  assert.equal(existingReleaseVerdict({ kind: "skill", name: "polite", version: "1.0.0", artifacts: artifact("polite", "f"), local: null, signed: catalog }).ok, false);
});

test("the guard reads the signed catalog only when a release is not simply this run's build, registers every refusal, and falls back to the last signed version", () => {
  let loads = 0;
  const logs = [];
  const annotations = [];
  const guard = createExistingReleaseGuard({ loadSigned: () => { loads += 1; return catalog; }, log: (line) => logs.push(line), annotate: (title, message) => annotations.push({ title, message }) });
  assert.equal(guard.check({ kind: "plugin", name: "alpha", version: "1.0.0", artifacts: artifact("alpha", "a"), local: { "alpha.tar.gz": sha("a") } }).ok, true);
  assert.equal(loads, 0, "the normal run does not read the catalog");
  assert.equal(guard.check({ kind: "plugin", name: "alpha", version: "1.0.0", artifacts: artifact("alpha", "a") }).ok, true);
  assert.equal(loads, 1);
  assert.deepEqual(guard.refusals, []);
  // A forged release of the next version is refused and registered; the plugin stays at its signed version when that release still holds the signed bytes.
  const forged = guard.check({ kind: "plugin", name: "alpha", version: "1.1.0", artifacts: artifact("alpha", "f") });
  assert.equal(forged.ok, false);
  assert.equal(guard.refusals.length, 1);
  assert.equal(annotations.length, 1);
  assert.equal(loads, 1, "the catalog is read once");
  const described = { artifacts: artifact("alpha", "a"), marker: "signed bytes" };
  assert.equal(guard.fallback({ kind: "plugin", name: "alpha", refusedVersion: "1.1.0", describe: (version) => (version === "1.0.0" ? described : null) }), described);
  // The signed version's own release was replaced: nothing legitimate to keep.
  assert.equal(guard.fallback({ kind: "plugin", name: "alpha", refusedVersion: "1.0.0", describe: () => assert.fail("not asked") }), null);
  // A plugin never signed has nothing to keep either.
  assert.equal(guard.fallback({ kind: "plugin", name: "fresh", refusedVersion: "1.0.0", describe: () => assert.fail("not asked") }), null);
  // The signed version's release no longer holds the signed bytes: refused too, and not kept.
  assert.equal(guard.fallback({ kind: "plugin", name: "alpha", refusedVersion: "1.1.0", describe: () => ({ artifacts: artifact("alpha", "f") }) }), null);
  assert.equal(guard.refusals.length, 2);
  // `peek` decides without registering.
  assert.equal(guard.peek({ kind: "plugin", name: "alpha", version: "9.9.9", artifacts: artifact("alpha", "f") }).ok, false);
  assert.equal(guard.refusals.length, 2);
});

test("when the signed catalog cannot be read or does not verify, the guard throws and nothing is listed from an existing release", () => {
  const guard = createExistingReleaseGuard({ loadSigned: () => { throw new Error("the live index-v2.json does not verify"); }, log: () => {}, annotate: () => {} });
  assert.deepEqual(guard.check({ kind: "plugin", name: "a", version: "1.0.0", artifacts: artifact("a", "a"), local: { "a.tar.gz": sha("a") } }), { ok: true, via: "build" }, "this run's own build needs no catalog");
  assert.throws(() => guard.check({ kind: "plugin", name: "a", version: "1.0.0", artifacts: artifact("a", "f") }), /does not verify/);
});

test("with no live catalog yet, only this run's build is listed", () => {
  const guard = createExistingReleaseGuard({ loadSigned: () => null, log: () => {}, annotate: () => {} });
  assert.equal(guard.check({ kind: "plugin", name: "a", version: "1.0.0", artifacts: artifact("a", "a"), local: { "a.tar.gz": sha("a") } }).ok, true);
  assert.equal(guard.check({ kind: "plugin", name: "a", version: "1.0.0", artifacts: artifact("a", "f") }).ok, false);
  assert.equal(guard.fallback({ kind: "plugin", name: "a", refusedVersion: "1.0.0", describe: () => assert.fail("not asked") }), null);
});

test("F-2: a refusal of a signed plugin with no verified version to keep would make the catalog lose it, and that is found; a refusal of something never signed loses nothing", () => {
  const refusals = [{ kind: "plugin", name: "alpha", version: "1.0.0" }, { kind: "plugin", name: "fresh", version: "1.0.0" }, { kind: "skill", name: "polite", version: "1.0.0" }];
  assert.deepEqual(droppedSignedEntries({ refusals, listed: new Set(), signed: catalog }), ["plugin alpha", "skill polite"]);
  assert.deepEqual(droppedSignedEntries({ refusals, listed: new Set(["plugin:alpha", "skill:polite"]), signed: catalog }), [], "kept at a verified version: nothing is lost");
  assert.deepEqual(droppedSignedEntries({ refusals, listed: new Set(), signed: null }), [], "no reference, nothing signed");
  const beta = signedShaIndex({ plugins: [], skills: [] }, new Map([["alpha@1.1.0-beta.1", new Set([sha("b")])]]));
  assert.deepEqual(droppedSignedEntries({ refusals: [refusals[0]], listed: new Set(), signed: beta }), ["plugin alpha"], "a plugin only the marketplace head lists is signed too");
});

test("the guard reports what its refusals would lose without reading anything new", () => {
  let loads = 0;
  const guard = createExistingReleaseGuard({ loadSigned: () => { loads += 1; return catalog; }, log: () => {}, annotate: () => {} });
  assert.deepEqual(guard.droppedSigned(new Set()), []);
  assert.equal(loads, 0, "no refusal: the catalog is not read");
  guard.check({ kind: "plugin", name: "alpha", version: "1.0.0", artifacts: artifact("alpha", "f") });
  assert.deepEqual(guard.droppedSigned(new Set()), ["plugin alpha"]);
  assert.deepEqual(guard.droppedSigned(new Set(["plugin:alpha"])), []);
  assert.equal(loads, 1);
});
