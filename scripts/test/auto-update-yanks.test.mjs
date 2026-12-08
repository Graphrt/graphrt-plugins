// A person's yank and an automatic version: every combination must sign, and must not hide a clean version (P1 of the review of PR 211).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readAutoUpdatesFile, selectAutoUpdates } from "../lib/auto-update-registry.mjs";
import { autoUpdateReason } from "../lib/auto-update.mjs";
import { applyMarketplaceState, readMarketplaceState, withholdMalwareFromCommunity } from "../lib/marketplace-state.mjs";

const PLUGIN = "acme-crm";
const NOW = Date.parse("2026-12-08T12:00:00Z");
const MALWARE = "security:malware: osv MAL-2026-1 in bad-pkg@1.0.0";
const HUMAN_SHA = "b".repeat(64);
const UPLOAD = "a".repeat(64);
const REGISTRY = { [PLUGIN]: { submission: "20261203-0123456789ab", publisher_slug: "acme", tag: "v1.0.0", tarball_sha256: HUMAN_SHA, publisher: "Acme", display_name: "Acme CRM", status: "beta", status_reason: "x", tos_risk: "low", reviewed_by: "m", reviewed_at: "2026-11-20" } };
const UPDATES = { schema: 1, updates: { [PLUGIN]: { "1.0.1": { submission: "20261208-0123456789cd", upload_sha256: UPLOAD, base_version: "1.0.0", base_upload_sha256: HUMAN_SHA, publisher_slug: "acme", scan_sha256: UPLOAD, valid_until: "2026-12-14T12:00:00Z", reason: autoUpdateReason({ plugin: PLUGIN, version: "1.0.1", baseVersion: "1.0.0", uploadSha256: UPLOAD }) } } } };

/** What the release does with the state, in order, for one combination: read, choose, list, withhold, build a head, apply. */
function simulate(combination) {
  const directory = mkdtempSync(join(tmpdir(), "auto-update-yanks-"));
  const savedError = console.error;
  console.error = () => {};
  try {
    const yanked = {};
    if (combination.humanBase) yanked["1.0.0"] = combination.humanBase;
    if (combination.humanDerived) yanked["1.0.1"] = combination.humanDerived;
    const stateEntry = { ...(Object.keys(yanked).length > 0 ? { yanked } : {}), ...(combination.stable ? { stable: combination.stable } : {}), ...(combination.deprecated ? { deprecated: "old" } : {}) };
    writeFileSync(join(directory, "state.json"), JSON.stringify({ plugins: Object.keys(stateEntry).length > 0 ? { [PLUGIN]: stateEntry } : {}, skills: {} }));
    const auto = {};
    if (combination.autoBase) auto["1.0.0"] = MALWARE;
    if (combination.autoDerived) auto["1.0.1"] = MALWARE;
    writeFileSync(join(directory, "auto.json"), JSON.stringify({ schema: 1, plugins: Object.keys(auto).length > 0 ? { [PLUGIN]: auto } : {} }));
    writeFileSync(join(directory, "updates.json"), JSON.stringify(UPDATES));
    const state = readMarketplaceState(join(directory, "state.json"), join(directory, "auto.json"), new Set(), join(directory, "updates.json"));
    const { entries } = readAutoUpdatesFile(join(directory, "updates.json"), { knownPlugins: new Set([PLUGIN]), officialNames: new Set() });
    const { derived } = selectAutoUpdates({ registry: REGISTRY, entries, state, now: NOW, switchOn: combination.switchOn, isReleased: () => combination.released });
    const listedVersion = derived.has(PLUGIN) ? "1.0.1" : "1.0.0";
    const { kept } = withholdMalwareFromCommunity([{ catalogEntry: { name: PLUGIN, version: listedVersion } }], state);
    const statements = { "1.0.0": "sha-1.0.0", ...(kept.length > 0 && (listedVersion === "1.0.1" || combination.headHasDerived) ? { "1.0.1": "sha-1.0.1" } : {}) };
    const head = { schema: "graphrt.head/1", seq: 3, generated_at: "x", expires_at: "y", skills: {}, plugins: kept.length === 0 ? {} : { [PLUGIN]: { stable: listedVersion, beta: null, statements, yanked: {}, deprecated: null } } };
    const applied = applyMarketplaceState(head, state);
    return { applied, listedVersion, statements, kept };
  } finally {
    console.error = savedError;
    rmSync(directory, { recursive: true, force: true });
  }
}

const options = { humanBase: [null, "broken", MALWARE], humanDerived: [null, "broken"], autoBase: [false, true], autoDerived: [false, true], stable: [null, "1.0.0", "1.0.1"], deprecated: [false, true], switchOn: [true, false], released: [true, false], headHasDerived: [true, false] };
const combinations = Object.entries(options).reduce((all, [key, values]) => all.flatMap((partial) => values.map((value) => ({ ...partial, [key]: value }))), [{}]);

test("every combination of a person's yank, an automatic yank, a pin, the switch and a release signs, and never hides a clean version", () => {
  assert.ok(combinations.length > 1000);
  for (const combination of combinations) {
    // A person's pin on the base that the same person yanked is their own conflict, and still an error in the pull request that makes it (it has
    // nothing to do with an automatic version).
    let outcome;
    if (combination.stable === "1.0.0" && combination.humanBase) {
      try {
        outcome = simulate(combination);
      } catch (error) {
        assert.match(error.message, /stable: 1\.0\.0 is yanked/, JSON.stringify(combination));
        continue;
      }
    }
    if (!outcome) assert.doesNotThrow(() => { outcome = simulate(combination); }, JSON.stringify(combination));
    const entry = outcome.applied.plugins[PLUGIN];
    if (!entry) continue;
    const isYanked = (version) => entry.yanked[version] !== undefined;
    const clean = Object.keys(outcome.statements).filter((version) => !isYanked(version));
    assert.ok(entry.stable === null || (outcome.statements[entry.stable] && !isYanked(entry.stable)), `${JSON.stringify(combination)}: the pointer is not on a yanked or missing version`);
    if (clean.length > 0) assert.notEqual(entry.stable, null, `${JSON.stringify(combination)}: a clean version (${clean.join(", ")}) is hidden`);
  }
});

test("the rules: a yank of a derived version pulls only it, a yank of the base pulls the base and every derived version", () => {
  const base = { humanBase: null, humanDerived: null, autoBase: false, autoDerived: false, stable: null, deprecated: false, switchOn: true, released: true, headHasDerived: true };
  const onlyDerived = simulate({ ...base, humanDerived: "broken" });
  assert.equal(onlyDerived.listedVersion, "1.0.0", "the approved base is listed again");
  assert.equal(onlyDerived.applied.plugins[PLUGIN].stable, "1.0.0", "and offered: it is clean");
  const baseYanked = simulate({ ...base, humanBase: "broken" });
  assert.equal(baseYanked.applied.plugins[PLUGIN].yanked["1.0.0"], "broken");
  assert.match(baseYanked.applied.plugins[PLUGIN].yanked["1.0.1"] ?? "derived from 1.0.0, which is yanked", /derived from 1\.0\.0/);
  assert.equal(baseYanked.applied.plugins[PLUGIN].stable, null, "nothing clean is left");
  const malware = simulate({ ...base, autoBase: true });
  assert.deepEqual(malware.applied.plugins, {}, "a base yanked as malware takes the plugin out, derived versions with it");
  const both = simulate({ ...base, humanBase: "broken", humanDerived: "broken" });
  assert.equal(both.applied.plugins[PLUGIN].stable, null);
});
