// F1: a GitHub release that already exists is listed in the signed catalog only when it is this run's build or already in the signed catalog.
import assert from "node:assert/strict";
import test from "node:test";
import { createExistingReleaseGuard } from "../lib/existing-releases.mjs";
import { existingReleaseVerdict, lostSignedEntries, rolledBackEntries, signedShaIndex, signedVersionOf } from "../lib/signed-catalog.mjs";

const sha = (letter) => letter.repeat(64);
const url = (assetName) => `https://github.com/Graphrt/graphrt-plugins/releases/download/x-v1/${assetName}`;
const catalog = signedShaIndex({
  plugins: [
    { name: "alpha", version: "1.0.0", sha256: sha("a"), tarball_url: url("alpha.tar.gz") },
    { name: "duck", version: "2.0.0", sha256: sha("d"), tarball_url: url("d3"), platforms: { "linux-x64": { sha256: sha("1"), tarball_url: url("d1") }, "linux-arm64": { sha256: sha("2"), tarball_url: url("d2") } } },
  ],
  skills: [{ name: "polite", version: "1.0.0", sha256: sha("5"), tarball_url: url("polite.tar.gz") }],
});
const artifact = (name, letter) => [{ tarballName: `${name}.tar.gz`, sha256: sha(letter) }];

test("the signed index lists the tarball of each plugin and skill, and the platforms' of a native plugin, and never throws", () => {
  assert.deepEqual(Object.fromEntries(catalog.versions.get("plugin:duck@2.0.0")), { d1: sha("1"), d2: sha("2"), d3: sha("d") });
  assert.equal(catalog.skills.get("polite").version, "1.0.0");
  assert.equal(signedVersionOf(catalog, "plugin", "alpha").version, "1.0.0");
  assert.equal(signedVersionOf(catalog, "skill", "polite").version, "1.0.0");
  assert.equal(signedVersionOf(catalog, "plugin", "nothing"), null);
  for (const bad of [null, undefined, "x", 7, [], {}, { plugins: "x" }, { plugins: [null, 1, "x", { name: 1 }, { name: "a" }, { name: "a", version: "1", sha256: "short" }] }]) {
    const index = signedShaIndex(bad);
    assert.ok(index.plugins instanceof Map && index.skills instanceof Map);
    assert.equal([...index.versions.values()].every((assets) => assets.size === 0), true);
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

test("S-2: a platform tarball is signed under its own name: the bytes of another platform, or two assets with the same bytes, are not what was signed", () => {
  const verdict = (artifacts) => existingReleaseVerdict({ kind: "plugin", name: "duck", version: "2.0.0", artifacts, local: null, signed: catalog });
  assert.equal(verdict([{ tarballName: "d1", sha256: sha("1") }, { tarballName: "d2", sha256: sha("2") }]).ok, true);
  assert.equal(verdict([{ tarballName: "d1", sha256: sha("2") }, { tarballName: "d2", sha256: sha("1") }]).ok, false, "the two platforms swapped");
  assert.equal(verdict([{ tarballName: "d1", sha256: sha("1") }, { tarballName: "d2", sha256: sha("1") }]).ok, false, "both with the bytes of one");
  assert.equal(verdict([{ tarballName: "other", sha256: sha("1") }]).ok, false, "a name that was never signed");
  const fromHead = signedShaIndex(null, new Map([["plugin:duck@2.1.0-beta.1", { "duck-2.1.0-beta.1.tar.gz": sha("b") }]]));
  assert.equal(existingReleaseVerdict({ kind: "plugin", name: "duck", version: "2.1.0-beta.1", artifacts: [{ tarballName: "duck-2.1.0-beta.1.tar.gz", sha256: sha("b") }], local: null, signed: fromHead }).ok, true);
  assert.equal(existingReleaseVerdict({ kind: "plugin", name: "duck", version: "2.1.0-beta.1", artifacts: [{ tarballName: "renamed.tar.gz", sha256: sha("b") }], local: null, signed: fromHead }).ok, false);
});

const prerelease = (version) => version.includes("-");
const everything = new Set(["plugin:alpha", "plugin:duck", "skill:polite"]);

test("L-3: the catalog loses nothing that the signed references list, whatever the reason; what was left out on purpose, and what the repository no longer has, is not a loss", () => {
  const lost = (overrides) => lostSignedEntries({ signed: catalog, listed: new Set(), inRepository: everything, onPurpose: new Set(), isPrerelease: prerelease, ...overrides });
  assert.deepEqual(lost({}), ["plugin alpha", "plugin duck", "skill polite"], "an empty catalog loses everything, with no refusal needed: a deleted release is a loss too");
  assert.deepEqual(lost({ listed: new Set(["plugin:alpha", "plugin:duck", "skill:polite"]) }), []);
  assert.deepEqual(lost({ listed: new Set(["plugin:duck", "skill:polite"]) }), ["plugin alpha"]);
  assert.deepEqual(lost({ listed: new Set(["plugin:duck", "skill:polite"]), onPurpose: new Set(["plugin:alpha"]) }), [], "L-1: yanked on purpose");
  assert.deepEqual(lost({ listed: new Set(["plugin:duck", "skill:polite"]), inRepository: new Set(["plugin:duck", "skill:polite"]) }), [], "removed from the repository by a commit");
  assert.deepEqual(lost({ listed: new Set(["plugin:duck", "skill:polite"]), isYanked: (kind, name) => kind === "plugin" && name === "alpha" }), [], "every stable signed version yanked in marketplace-state.json: on purpose, even with no release left to read");
  assert.deepEqual(lost({ listed: new Set(["plugin:duck", "skill:polite"]), isYanked: () => false }), ["plugin alpha"]);
  assert.deepEqual(lost({ signed: null }), [], "no reference, nothing signed");
  const betaOnly = signedShaIndex(null, new Map([["plugin:fresh@1.0.0-beta.1", { "fresh.tar.gz": sha("b") }]]));
  assert.deepEqual(lostSignedEntries({ signed: betaOnly, listed: new Set(), inRepository: new Set(["plugin:fresh"]), onPurpose: new Set(), isPrerelease: prerelease }), [], "a plugin with betas only is not in the static catalog");
  const stable = signedShaIndex(null, new Map([["plugin:fresh@1.0.0", { "fresh.tar.gz": sha("b") }]]));
  assert.deepEqual(lostSignedEntries({ signed: stable, listed: new Set(), inRepository: new Set(["plugin:fresh"]), onPurpose: new Set(), isPrerelease: prerelease }), ["plugin fresh"], "a plugin only the signed marketplace head lists is signed too");
});

test("the guard loads the reference even when nothing was refused, and answers from it", () => {
  let loads = 0;
  const guard = createExistingReleaseGuard({ loadSigned: () => { loads += 1; return catalog; }, log: () => {}, annotate: () => {} });
  assert.deepEqual(guard.lostSigned({ listed: new Set(), inRepository: everything, onPurpose: new Set(), isPrerelease: prerelease }), ["plugin alpha", "plugin duck", "skill polite"]);
  assert.deepEqual(guard.lostSigned({ listed: everything, inRepository: everything, onPurpose: new Set(), isPrerelease: prerelease }), []);
  assert.equal(loads, 1);
});

test("S-1: the version a plugin falls back to is the one the signed head points `stable` at when that is newer than the static catalog's, and never an older one", () => {
  const index = { plugins: [{ name: "alpha", version: "1.0.0", sha256: sha("a"), tarball_url: url("alpha-1.0.0.tar.gz") }], skills: [] };
  const marketplace = (stable) => ({ assets: new Map([["plugin:alpha@1.1.0", { "alpha-1.1.0.tar.gz": sha("b") }]]), stable: new Map([["plugin:alpha", stable]]) });
  assert.equal(signedVersionOf(signedShaIndex(index, marketplace("1.1.0")), "plugin", "alpha").version, "1.1.0", "the head is ahead of the replayed static catalog");
  assert.equal(signedVersionOf(signedShaIndex(index, marketplace(null)), "plugin", "alpha").version, "1.0.0", "no pointer: the static catalog");
  assert.equal(signedVersionOf(signedShaIndex(index, marketplace("0.9.0")), "plugin", "alpha").version, "1.0.0", "a pointer to a version nobody signed here, or an older one, never moves it back");
  assert.equal(signedVersionOf(signedShaIndex(null, marketplace("1.1.0")), "plugin", "alpha").version, "1.1.0", "no static catalog at all (it was deleted): the head");
});

test("N-4: a catalog never lists a plugin or skill below the version the signed references have, unless a person yanked or pinned it", () => {
  const index = { plugins: [{ name: "alpha", version: "1.0.0", sha256: sha("a"), tarball_url: url("alpha-1.0.0.tar.gz") }], skills: [{ name: "polite", version: "2.0.0", sha256: sha("5"), tarball_url: url("polite-2.0.0.tar.gz") }] };
  const marketplace = { assets: new Map([["plugin:alpha@1.1.0", { "alpha-1.1.0.tar.gz": sha("b") }]]), stable: new Map([["plugin:alpha", "1.1.0"]]) };
  const signed = signedShaIndex(index, marketplace);
  const final = (alpha, polite) => ({ plugins: alpha ? [{ name: "alpha", version: alpha }] : [], skills: polite ? [{ name: "polite", version: polite }] : [] });
  assert.deepEqual(rolledBackEntries({ signed, indexV2: final("1.1.0", "2.0.0") }), [], "at the signed versions");
  assert.deepEqual(rolledBackEntries({ signed, indexV2: final("1.2.0", "2.1.0") }), [], "ahead is not a rollback");
  assert.deepEqual(rolledBackEntries({ signed, indexV2: final("1.0.0", "2.0.0") }), ["plugin alpha 1.1.0 -> 1.0.0"], "the head is ahead of the static catalog: the newest release was deleted");
  assert.deepEqual(rolledBackEntries({ signed, indexV2: final("1.1.0", "1.0.0") }), ["skill polite 2.0.0 -> 1.0.0"]);
  assert.deepEqual(rolledBackEntries({ signed, indexV2: final("1.0.0", "2.0.0"), isYanked: (kind, name, version) => kind === "plugin" && name === "alpha" && version === "1.1.0" }), [], "yanked on purpose");
  assert.deepEqual(rolledBackEntries({ signed, indexV2: final("1.0.0", "2.0.0"), isPinned: (kind, name) => name === "alpha" }), [], "pinned by a person");
  assert.deepEqual(rolledBackEntries({ signed, indexV2: final(null, null) }), [], "a plugin that is not listed is a loss (another check), not a rollback");
  assert.deepEqual(rolledBackEntries({ signed: null, indexV2: final("0.1.0", "0.1.0") }), [], "no reference");
});

test("the skills of the signed head are a reference as the plugins' are: the version a skill falls back to follows the head's stable pointer", () => {
  const index = { plugins: [], skills: [{ name: "polite", version: "1.0.0", sha256: sha("5"), tarball_url: url("polite-1.0.0.tar.gz") }] };
  const marketplace = { assets: new Map([["skill:polite@1.1.0", { "polite-1.1.0.tar.gz": sha("6") }]]), stable: new Map([["skill:polite", "1.1.0"]]) };
  const signed = signedShaIndex(index, marketplace);
  assert.equal(signedVersionOf(signed, "skill", "polite").version, "1.1.0");
  assert.equal(existingReleaseVerdict({ kind: "skill", name: "polite", version: "1.1.0", artifacts: [{ tarballName: "polite-1.1.0.tar.gz", sha256: sha("6") }], local: null, signed }).ok, true);
});
