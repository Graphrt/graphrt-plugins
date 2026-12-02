import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareApiWithIndex, createDirectoryStore, publishMarketplace, readVerifiedEnvelope, refreshMarketplaceHead, renderEnvelope, trustedCommentOf,
} from "../lib/marketplace-publish.mjs";

const minisignAvailable = spawnSync("minisign", ["-v"], { encoding: "utf8" }).status === 0;
const skipWithoutMinisign = minisignAvailable ? false : "minisign is not installed";
const BASE = "https://plugins.example";
const RELEASES = "https://github.com/Graphrt/graphrt-plugins/releases/download";

function pluginEntry(name, version, tarballSha = "a".repeat(64)) {
  return {
    name, display_name: name, version, description: `${name} plugin`, icon_url: `${RELEASES}/catalog/icon-${name}-0123456789ab.svg`,
    tarball_url: `${RELEASES}/${name}-v${version}/${name}-${version}.tar.gz`, sha256: tarballSha, size_bytes: 10, status: "beta",
    detail_url: `${RELEASES}/catalog/plugin-${name}-${version}.json`, detail_sha256: "d".repeat(64), detail_size_bytes: 3,
  };
}

function withScratch(action) {
  const directory = mkdtempSync(join(tmpdir(), "marketplace-publish-test-"));
  try {
    return action(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function keyPair(directory) {
  const keyPath = join(directory, "throwaway.key");
  const publicKeyPath = join(directory, "throwaway.pub");
  const result = spawnSync("minisign", ["-G", "-W", "-p", publicKeyPath, "-s", keyPath], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return { keyPath, publicKeyPath };
}

function stage(catalogDirectory, entries) {
  for (const name of ["icons", "details"]) mkdirSync(join(catalogDirectory, name), { recursive: true });
  for (const entry of entries) {
    writeFileSync(join(catalogDirectory, "icons", `icon-${entry.name}-0123456789ab.svg`), "<svg/>");
    writeFileSync(join(catalogDirectory, "details", `plugin-${entry.name}-${entry.version}.json`), "{}\n");
  }
}

function setup(directory, plugins) {
  const keys = keyPair(directory);
  const catalogDirectory = join(directory, "catalog");
  stage(catalogDirectory, plugins);
  const storeRoot = join(directory, "bucket");
  return { ...keys, catalogDirectory, storeRoot, store: createDirectoryStore(storeRoot) };
}

function publish(context, directory, indexV2, generatedAt, extra = {}) {
  return publishMarketplace({
    store: context.store, indexV2, catalogDirectory: context.catalogDirectory, workDirectory: mkdtempSync(join(directory, "work-")),
    keyPath: context.keyPath, publicKeyPath: context.publicKeyPath, generatedAt, baseUrl: BASE, log: () => {}, ...extra,
  });
}

function storedHead(context) {
  return readVerifiedEnvelope(readFileSync(join(context.storeRoot, "v1", "head.json")), "head", { workDirectory: join(context.storeRoot, "..", "check"), publicKeyPath: context.publicKeyPath }).document;
}

test("the trusted comment is read from a signature", () => {
  assert.equal(trustedCommentOf("untrusted comment: x\nRW...\ntrusted comment: graphrt head seq=1 sha256=ab\nsig\n"), "graphrt head seq=1 sha256=ab");
  assert.throws(() => trustedCommentOf("untrusted comment: x\n"), /no trusted comment/);
});

test("a publish uploads blobs, content addressed statements and the head; the next one carries everything over", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const indexV1 = { plugins: [pluginEntry("a", "1.0.0"), pluginEntry("b", "0.1.0")], skills: [] };
    const context = setup(directory, [...indexV1.plugins, pluginEntry("a", "1.1.0")]);
    const first = publish(context, directory, indexV1, new Date("2026-12-02T00:00:00Z"));
    assert.deepEqual(first, { seq: 1, statements: 2, uploaded: true });
    const statementFiles = readdirSync(join(context.storeRoot, "v1", "statements"));
    assert.equal(statementFiles.length, 2);
    for (const fileName of statementFiles) {
      const envelope = JSON.parse(readFileSync(join(context.storeRoot, "v1", "statements", fileName), "utf8"));
      assert.equal(`${createHash("sha256").update(envelope.statement).digest("hex")}.json`, fileName);
    }
    assert.ok(existsSync(join(context.storeRoot, "v1", "blobs", "icons", "icon-a-0123456789ab.svg")));
    assert.equal(storedHead(context).seq, 1);

    // A new version of a: seq 2, a keeps 1.0.0 pinned, b's statement is unchanged.
    const indexV2 = { plugins: [pluginEntry("a", "1.1.0"), pluginEntry("b", "0.1.0")], skills: [] };
    const second = publish(context, directory, indexV2, new Date("2026-12-03T00:00:00Z"));
    assert.equal(second.seq, 2);
    const head = storedHead(context);
    assert.deepEqual(Object.keys(head.plugins.a.statements), ["1.0.0", "1.1.0"]);
    assert.equal(head.plugins.a.stable, "1.1.0");
    assert.equal(readdirSync(join(context.storeRoot, "v1", "statements")).length, 3);

    // A published version's tarball may not change.
    const changed = { plugins: [pluginEntry("a", "1.1.0", "9".repeat(64)), pluginEntry("b", "0.1.0")], skills: [] };
    assert.throws(() => publish(context, directory, changed, new Date("2026-12-04T00:00:00Z")), /refusing to change published versions/);
    assert.equal(storedHead(context).seq, 2);
  });
});

test("refresh re-signs the head with a new seq and expiry and keeps everything else", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const index = { plugins: [pluginEntry("a", "1.0.0")], skills: [] };
    const context = setup(directory, index.plugins);
    publish(context, directory, index, new Date("2026-12-02T00:00:00Z"));
    const before = storedHead(context);
    const result = refreshMarketplaceHead({ store: context.store, workDirectory: mkdtempSync(join(directory, "work-")), keyPath: context.keyPath, publicKeyPath: context.publicKeyPath, generatedAt: new Date("2026-12-09T00:00:00Z"), log: () => {} });
    assert.deepEqual(result, { seq: 2, uploaded: true });
    const after = storedHead(context);
    assert.equal(after.expires_at, "2026-12-23T00:00:00Z");
    assert.deepEqual(after.plugins, before.plugins);
  });
});

test("refresh without a published head does nothing", () => {
  withScratch((directory) => {
    const result = refreshMarketplaceHead({ store: createDirectoryStore(join(directory, "bucket")), workDirectory: directory, keyPath: join(directory, "none"), log: () => {} });
    assert.deepEqual(result, { seq: null, uploaded: false });
  });
});

test("a stored head that does not verify stops the publish", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const index = { plugins: [pluginEntry("a", "1.0.0")], skills: [] };
    const context = setup(directory, index.plugins);
    publish(context, directory, index, new Date("2026-12-02T00:00:00Z"));
    const headPath = join(context.storeRoot, "v1", "head.json");
    const envelope = JSON.parse(readFileSync(headPath, "utf8"));
    writeFileSync(headPath, renderEnvelope("head", Buffer.from(envelope.head.replace('"seq":1', '"seq":99')), envelope.signature));
    assert.throws(() => publish(context, directory, index, new Date("2026-12-03T00:00:00Z")), /verif|signature/i);
  });
});

test("a head written by another run in between is not overwritten", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const index = { plugins: [pluginEntry("a", "1.0.0")], skills: [] };
    const context = setup(directory, index.plugins);
    publish(context, directory, index, new Date("2026-12-02T00:00:00Z"));
    // A store whose head changes after it was read: the conditional write must refuse.
    const racing = { ...context.store, get: (key, path) => {
      const stored = context.store.get(key, path);
      if (key === "head.json" && stored) context.store.put("head.json", join(context.storeRoot, "v1", "head.json"));
      return stored;
    } };
    assert.throws(() => publish({ ...context, store: racing }, directory, index, new Date("2026-12-03T00:00:00Z")), /changed while this run was publishing/);
  });
});

test("a dry run uploads nothing", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const index = { plugins: [pluginEntry("a", "1.0.0")], skills: [] };
    const context = setup(directory, index.plugins);
    const result = publish(context, directory, index, new Date("2026-12-02T00:00:00Z"), { dryRun: true });
    assert.equal(result.uploaded, false);
    assert.ok(!existsSync(join(context.storeRoot, "v1", "head.json")));
  });
});

function fakeApi(pages) {
  return async (url) => {
    const { pathname, searchParams } = new URL(url);
    const key = pathname === "/v1/healthz" ? pathname : `${pathname}?channel=${searchParams.get("channel")}`;
    const body = pages[key] ?? { items: [] };
    return { ok: true, status: 200, json: async () => body };
  };
}

test("the API check waits for the new seq and compares each channel with index-v2.json", async () => {
  const indexV2 = { plugins: [pluginEntry("a", "1.1.0"), pluginEntry("b", "2.0.0-beta.1")], skills: [] };
  const agreeing = fakeApi({
    "/v1/healthz": { seq: 5 },
    "/v1/plugins?channel=stable": { items: [{ name: "a", version: "1.1.0" }] },
    "/v1/plugins?channel=beta": { items: [{ name: "a", version: "1.1.0" }, { name: "b", version: "2.0.0-beta.1" }] },
  });
  assert.deepEqual(await compareApiWithIndex({ baseUrl: BASE, indexV2, seq: 5, fetchImplementation: agreeing, log: () => {} }), []);

  const stale = fakeApi({
    "/v1/healthz": { seq: 5 },
    "/v1/plugins?channel=stable": { items: [{ name: "a", version: "1.0.0" }, { name: "c", version: "1.0.0" }] },
    "/v1/plugins?channel=beta": { items: [] },
  });
  const problems = await compareApiWithIndex({ baseUrl: BASE, indexV2, seq: 5, fetchImplementation: stale, log: () => {} });
  assert.equal(problems.length, 3);
  assert.match(problems.join("\n"), /a: index-v2.json lists 1.1.0, the API's stable serves 1.0.0/);
  assert.match(problems.join("\n"), /c: served by the API, not in index-v2.json/);

  const behind = fakeApi({ "/v1/healthz": { seq: 4 } });
  const timedOut = await compareApiWithIndex({ baseUrl: BASE, indexV2, seq: 5, fetchImplementation: behind, timeoutMilliseconds: 0, log: () => {} });
  assert.match(timedOut[0], /still serves head seq 4/);
});

test("pre-releases get beta statements, and marketplace-state.json yanks are signed into the head", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const index = { plugins: [pluginEntry("a", "1.0.0")], skills: [] };
    const beta = pluginEntry("a", "1.1.0-beta.1");
    const context = setup(directory, [...index.plugins, beta]);
    publish(context, directory, index, new Date("2026-12-02T00:00:00Z"), { prereleasePlugins: [beta] });
    let head = storedHead(context);
    assert.equal(head.plugins.a.stable, "1.0.0");
    assert.equal(head.plugins.a.beta, "1.1.0-beta.1");

    const state = { plugins: { a: { yanked: { "1.1.0-beta.1": "crashes" }, deprecated: "use b" } }, skills: {} };
    const result = refreshMarketplaceHead({ store: context.store, workDirectory: mkdtempSync(join(directory, "work-")), state, keyPath: context.keyPath, publicKeyPath: context.publicKeyPath, generatedAt: new Date("2026-12-03T00:00:00Z"), log: () => {} });
    assert.equal(result.uploaded, true);
    head = storedHead(context);
    assert.deepEqual(head.plugins.a.yanked, { "1.1.0-beta.1": "crashes" });
    assert.equal(head.plugins.a.beta, null);
    assert.equal(head.plugins.a.deprecated, "use b");

    // A later publish keeps applying the state.
    publish(context, directory, index, new Date("2026-12-04T00:00:00Z"), { state });
    assert.deepEqual(storedHead(context).plugins.a.yanked, { "1.1.0-beta.1": "crashes" });
  });
});
