import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BASELINE, MANIFEST_FEATURES, SANDBOX_PERMISSION_KEYS, appRequirementFields, compareAppVersions, describeAppRequirement, findDeclaredRequirementProblems,
  findUnaccountedManifestFeatures, parseAppVersion, readDeclaredRequirements,
} from "../lib/app-requirements.mjs";
import { buildCatalogV2Entry, buildPluginDetail, renderPluginDetail } from "../lib/catalog-v2.mjs";
import { assembleCatalogEntry, buildCatalogEntry, catalogPermissions, listPluginNames } from "../lib/plugin-package.mjs";
import { SANDBOX_MIN_GRAPHRT_VERSION } from "../lib/plugin-sandbox.mjs";
import { compareGraphrtVersions } from "../../shared/lib/operations.mjs";
import { REPO_ROOT } from "../plugins.mjs";

const processManifest = {
  name: "open-meteo", version: "1.0.0", description: "Weather", runtime: "process", command: "node", args: ["plugin.mjs"],
  permissions: { network: true, secrets: false, env: [] }, limits: { timeout_ms: 1000, max_concurrency: 2 },
  nodes: [{ kind: "open-meteo.forecast", title: "Forecast", description: "d", category: "integration", config_schema: { type: "object" }, outputs: [{ name: "data", type: "any", description: "d" }] }],
  tools: [{ name: "forecast", description: "d", parameters: { type: "object" } }],
};

function repoManifest(pluginName) {
  return JSON.parse(readFileSync(join(REPO_ROOT, pluginName, "graphrt-plugin.json"), "utf8"));
}

test("parses and orders app versions by number, not by text", () => {
  assert.deepEqual(parseAppVersion("0.2.0"), [0, 2, 0]);
  for (const invalid of ["0.2", "v0.2.0", "0.2.0-beta", "01.2.0", "", null, 2]) assert.equal(parseAppVersion(invalid), null, String(invalid));
  assert.ok(compareAppVersions("0.10.0", "0.9.9") > 0);
  assert.ok(compareAppVersions("0.1.8", "0.2.0") < 0);
  assert.ok(compareAppVersions("1.0.0", "0.99.99") > 0);
  assert.equal(compareAppVersions("0.2.0", "0.2.0"), 0);
  assert.throws(() => compareAppVersions("0.2", "0.2.0"), /`0.2` is not an app version/);
});

test("a plugin that uses nothing new needs no minimum version", () => {
  assert.deepEqual(describeAppRequirement(processManifest, {}), { minAppVersion: null, reasons: [] });
  assert.deepEqual(appRequirementFields(processManifest, {}), {});
});

test("the minimum version comes from what the manifest uses", () => {
  assert.equal(describeAppRequirement({ ...processManifest, triggers: [{ id: "x", title: "X", watch: "forecast" }] }, {}).minAppVersion, "0.2.0");
  // The key alone is enough: the strict reader of an older app refuses it even when it is empty.
  assert.equal(describeAppRequirement({ ...processManifest, triggers: [] }, {}).minAppVersion, "0.2.0");
  assert.equal(describeAppRequirement({ ...processManifest, templates: [] }, {}).minAppVersion, "0.2.0");
  const preset = { name: "upwork", version: "1.0.0", runtime: "mcp", mcp: { url: "https://mcp.example.test/mcp" }, permissions: { network: true } };
  assert.deepEqual(appRequirementFields(preset, {}), { min_app_version: "0.2.0" });
});

test("a declared floor raises the version and never lowers what the manifest needs", () => {
  const withTriggers = { ...processManifest, triggers: [] };
  const raised = describeAppRequirement(withTriggers, { "open-meteo": { min_app_version: "0.10.0", reason: "needs the new map view" } });
  assert.equal(raised.minAppVersion, "0.10.0");
  assert.deepEqual(raised.reasons.map((entry) => entry.minAppVersion), ["0.2.0", "0.10.0"]);
  assert.equal(describeAppRequirement(withTriggers, { "open-meteo": { min_app_version: "0.1.0", reason: "old" } }).minAppVersion, "0.2.0");
  assert.equal(describeAppRequirement(processManifest, { "another-plugin": { min_app_version: "9.0.0", reason: "x" } }).minAppVersion, null);
  // An inherited object key is not a declaration.
  assert.equal(describeAppRequirement({ ...processManifest, name: "constructor" }, {}).minAppVersion, null);
});

test("reports invalid declared floors", () => {
  const problems = findDeclaredRequirementProblems(
    {
      "ui-render": { min_app_version: "0.2.0", reason: "draws cards" },
      ghost: { min_app_version: "0.2.0", reason: "x" },
      bmkg: { min_app_version: "0.2", reason: " ", owner: "me" },
      fonnte: "0.2.0",
    },
    ["bmkg", "fonnte", "ui-render"],
  );
  assert.deepEqual(problems, [
    "ghost: no such plugin directory",
    "bmkg: unknown field `owner`",
    'bmkg: `min_app_version` must be major.minor.patch, e.g. "0.2.0"',
    "bmkg: `reason` must say what the app has to be able to do",
    "fonnte: the entry must be an object",
  ]);
});

test("a manifest feature without a known first version is reported", () => {
  assert.deepEqual(findUnaccountedManifestFeatures(processManifest), []);
  const future = {
    ...processManifest,
    runtime: "container",
    widgets: [],
    permissions: { network: true, camera: true },
    limits: { timeout_ms: 1, max_memory_mb: 64 },
    nodes: [{ ...processManifest.nodes[0], badge: "new", outputs: [{ name: "image", type: "image", mime: "image/png" }] }],
  };
  const found = findUnaccountedManifestFeatures(future).map((problem) => problem.replace(/ is not read by Desktop .*/, ""));
  assert.deepEqual(found, [
    "open-meteo: manifest key `widgets`",
    "open-meteo: runtime `container`",
    "open-meteo: permissions key `camera`",
    "open-meteo: limits key `max_memory_mb`",
    "open-meteo: node open-meteo.forecast: key `badge`",
    "open-meteo: node open-meteo.forecast: output key `mime`",
    "open-meteo: node open-meteo.forecast: output type `image`",
  ]);
  assert.match(findUnaccountedManifestFeatures(future)[0], new RegExp(`is not read by Desktop ${BASELINE.appVersion.replaceAll(".", "\\.")} and has no entry in MANIFEST_FEATURES`));
});

test("permission and limit keys of a feature are known and raise the app floor", () => {
  const python = {
    ...processManifest,
    environment: { python: "3.12.8", lockfile: "requirements.txt" },
    permissions: { network: true, files: ["read", "write"] },
    limits: { timeout_ms: 1, max_file_bytes: 1024 },
  };
  assert.deepEqual(findUnaccountedManifestFeatures(python), []);
  assert.equal(describeAppRequirement(python, {}).minAppVersion, "0.4.0");
  assert.equal(describeAppRequirement(processManifest, {}).minAppVersion, null);
});

test("every manifest feature states a valid version and what it covers", () => {
  for (const feature of MANIFEST_FEATURES) {
    assert.ok(parseAppVersion(feature.minAppVersion), feature.id);
    assert.ok(compareAppVersions(feature.minAppVersion, BASELINE.appVersion) > 0, `${feature.id} must be newer than the baseline`);
    assert.ok(feature.reason.trim(), feature.id);
    for (const key of feature.manifestKeys ?? []) assert.ok(!BASELINE.manifestKeys.has(key), `${key} is already in the baseline`);
    for (const key of feature.permissionKeys ?? []) assert.ok(!BASELINE.permissionKeys.has(key), `${key} is already in the baseline`);
    for (const key of feature.limitKeys ?? []) assert.ok(!BASELINE.limitKeys.has(key), `${key} is already in the baseline`);
  }
  assert.equal(new Set(MANIFEST_FEATURES.map((feature) => feature.id)).size, MANIFEST_FEATURES.length);
});

test("the repo's plugins: every feature in use is accounted for and the declared floors are valid", () => {
  const pluginNames = listPluginNames();
  assert.deepEqual(findDeclaredRequirementProblems(readDeclaredRequirements(), pluginNames), []);
  assert.deepEqual(pluginNames.flatMap((pluginName) => findUnaccountedManifestFeatures(repoManifest(pluginName))), []);
});

/** A repo manifest as it was before it declared sandbox permissions: these tests are about the other features. */
function beforeSandbox(manifest, minGraphrtVersion) {
  const { domains, fs, exec, ...permissions } = manifest.permissions ?? {};
  const copy = { ...manifest, permissions };
  if (minGraphrtVersion === undefined) delete copy.min_graphrt_version;
  else copy.min_graphrt_version = minGraphrtVersion;
  return copy;
}

test("catalog entries carry min_app_version in v1 and v2, and only when a plugin needs one", () => {
  const tarball = { sha256: "f".repeat(64), sizeBytes: 123 };
  const meetingNotes = repoManifest("meeting-notes");
  const meetingEntry = buildCatalogEntry(meetingNotes, tarball);
  assert.equal(meetingEntry.min_app_version, "0.2.0");
  assert.equal(buildCatalogV2Entry(meetingEntry, renderPluginDetail(buildPluginDetail(meetingNotes))).min_app_version, "0.2.0");
  assert.equal(buildCatalogEntry(beforeSandbox(repoManifest("ui-render"), "0.7.0"), tarball).min_app_version, "0.3.0");
  assert.equal(buildCatalogEntry(repoManifest("upwork"), tarball).min_app_version, "0.2.0");

  const plain = beforeSandbox(repoManifest("open-meteo"));
  const plainEntry = buildCatalogEntry(plain, tarball);
  assert.ok(!Object.hasOwn(plainEntry, "min_app_version"));
  assert.ok(!Object.hasOwn(buildCatalogV2Entry(plainEntry, renderPluginDetail(buildPluginDetail(plain))), "min_app_version"));
});

test("a community entry gets its version from its manifest, never from this repo's declared floors", () => {
  const listing = {
    displayName: "UI Render", iconAssetName: "icon-x-0123456789ab.svg", tarballUrl: "https://example.invalid/x.tar.gz", needsBrowser: false,
    statusEntry: { status: "beta", reason: "r", tos_risk: "none" }, source: "community", publisher: "Acme", repositoryUrl: "https://github.com/acme/x",
    readmeUrl: "https://github.com/acme/x/blob/v1.0.0/README.md",
  };
  const tarball = { sha256: "0".repeat(64), sizeBytes: 1 };
  assert.ok(!Object.hasOwn(assembleCatalogEntry({ ...processManifest, name: "ui-render" }, tarball, listing), "min_app_version"));
  assert.equal(assembleCatalogEntry({ ...processManifest, triggers: [] }, tarball, listing).min_app_version, "0.2.0");
});

test("a plugin with min_graphrt_version needs Desktop 0.3.0, and the catalog copies the field into v1 and v2", () => {
  const tarball = { sha256: "f".repeat(64), sizeBytes: 123 };
  const slack = beforeSandbox(repoManifest("slack"), "0.7.0");
  const slackEntry = buildCatalogEntry(slack, tarball);
  assert.equal(slackEntry.min_app_version, "0.3.0");
  assert.equal(slackEntry.min_graphrt_version, "0.7.0");
  assert.equal(buildCatalogV2Entry(slackEntry, renderPluginDetail(buildPluginDetail(slack))).min_graphrt_version, "0.7.0");
  assert.ok(!Object.hasOwn(buildCatalogEntry(beforeSandbox(repoManifest("open-meteo")), tarball), "min_graphrt_version"));
});

const sandboxFeature = MANIFEST_FEATURES.find((feature) => feature.id === "plugin-sandbox");
const usesSandboxKeys = (manifest) => SANDBOX_PERMISSION_KEYS.some((key) => Object.hasOwn(manifest.permissions ?? {}, key));

test("sandbox permissions need Desktop 0.4.7, the first release whose graphrt reads them and is 0.13.0 or newer", () => {
  const tarball = { sha256: "f".repeat(64), sizeBytes: 123 };
  assert.equal(sandboxFeature.minAppVersion, "0.4.7");
  assert.equal(sandboxFeature.graphrtVersion, "0.13.0", "the graphrt inside Desktop 0.4.7 (its Cargo.lock)");
  assert.ok(compareGraphrtVersions(SANDBOX_MIN_GRAPHRT_VERSION, sandboxFeature.graphrtVersion) <= 0, "every sandbox manifest needs SANDBOX_MIN_GRAPHRT_VERSION: the floor's Desktop must have it");
  for (const pluginName of ["google-tag-manager", "notion-api", "supabase"]) {
    const manifest = repoManifest(pluginName);
    const entry = buildCatalogEntry(manifest, tarball);
    assert.equal(entry.min_app_version, "0.4.7", pluginName);
    assert.equal(buildCatalogV2Entry(entry, renderPluginDetail(buildPluginDetail(manifest))).min_app_version, "0.4.7", pluginName);
  }
  for (const permissions of [{ domains: [] }, { fs: { read: [], write: [] } }, { exec: false }, { secret_names: [] }]) {
    const manifest = { ...processManifest, permissions: { ...processManifest.permissions, ...permissions } };
    assert.equal(describeAppRequirement(manifest, {}).minAppVersion, "0.4.7", Object.keys(permissions)[0]);
  }
  assert.equal(describeAppRequirement(beforeSandbox(repoManifest("notion-api"), "0.7.0"), {}).minAppVersion, "0.3.0");
});

test("no manifest with sandbox keys needs a newer graphrt than the one inside the floor's Desktop", () => {
  // The floor only looks at whether a key is there. A plugin that also needs a newer graphrt than Desktop 0.4.7 has
  // would be offered to 0.4.7 and refused by it: give that need its own MANIFEST_FEATURES entry (or floor) first.
  const tooNew = listPluginNames().map(repoManifest).filter((manifest) => usesSandboxKeys(manifest)
    && compareGraphrtVersions(manifest.min_graphrt_version ?? "0.0.0", sandboxFeature.graphrtVersion) > 0);
  assert.deepEqual(tooNew.map(({ name, min_graphrt_version: needs }) => `${name} needs graphrt ${needs}`), []);
});

test("the catalog entry lists the sandbox permissions of the three released betas as their manifests write them", () => {
  const tarball = { sha256: "f".repeat(64), sizeBytes: 123 };
  const expected = {
    "google-tag-manager": { domains: ["oauth2.googleapis.com", "tagmanager.googleapis.com"], exec: false },
    "notion-api": { domains: ["api.notion.com"], fs: { read: ["${GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR}"], write: [] }, exec: false },
    supabase: { fs: { read: ["${GRAPHRT_PLUGIN_SUPABASE__UPLOAD_DIR}"], write: ["${GRAPHRT_PLUGIN_SUPABASE__DOWNLOAD_DIR}"] }, exec: false },
  };
  for (const [pluginName, sandbox] of Object.entries(expected)) {
    const manifest = repoManifest(pluginName);
    const entry = buildCatalogEntry(manifest, tarball);
    const v2Entry = buildCatalogV2Entry(entry, renderPluginDetail(buildPluginDetail(manifest)));
    for (const permissions of [entry.permissions, v2Entry.permissions]) {
      assert.deepEqual(permissions, { network: true, secrets: true, env: manifest.permissions.env, ...sandbox }, pluginName);
    }
  }
});

/**
 * What a manifest asks for that the entry does not list, in the terms Desktop 0.4.6+ compares
 * (`PluginPermissions::requests_beyond`): plaintext secrets, settings, secret names, hosts, folders, programs.
 */
function askedBeyondEntry(manifestPermissions, entryPermissions) {
  const missing = [];
  const list = (value) => (Array.isArray(value) ? value : []);
  const absent = (wanted, listed) => list(wanted).filter((item) => !list(listed).includes(item));
  if (manifestPermissions.secrets === true && entryPermissions.secrets !== true) missing.push("plaintext secrets");
  for (const key of ["env", "secret_names", "domains"]) missing.push(...absent(manifestPermissions[key], entryPermissions[key]).map((item) => `${key} ${item}`));
  const writable = list(entryPermissions.fs?.write);
  missing.push(...absent(manifestPermissions.fs?.read, [...list(entryPermissions.fs?.read), ...writable]).map((item) => `fs.read ${item}`));
  missing.push(...absent(manifestPermissions.fs?.write, writable).map((item) => `fs.write ${item}`));
  const exec = manifestPermissions.exec;
  if (exec === true && entryPermissions.exec !== true) missing.push("any program");
  if (Array.isArray(exec) && entryPermissions.exec !== true) missing.push(...absent(exec, entryPermissions.exec).map((item) => `program ${item}`));
  return missing;
}

test("every repo plugin: its catalog entry lists everything its manifest asks for, and unchanged entries stay byte for byte", () => {
  const tarball = { sha256: "f".repeat(64), sizeBytes: 123 };
  const problems = [];
  for (const pluginName of listPluginNames()) {
    const manifest = repoManifest(pluginName);
    const permissions = buildCatalogEntry(manifest, tarball).permissions;
    const missing = askedBeyondEntry(manifest.permissions ?? {}, permissions);
    if (missing.length > 0) problems.push(`${pluginName}: ${missing.join(", ")}`);
    if (!usesSandboxKeys(manifest)) {
      const before = { network: Boolean(manifest.permissions?.network), secrets: Boolean(manifest.permissions?.secrets), env: manifest.permissions?.env ?? [] };
      if (JSON.stringify(permissions) !== JSON.stringify(before)) problems.push(`${pluginName}: the entry of a plugin without sandbox keys changed`);
    }
  }
  assert.deepEqual(problems, []);
});

test("the entry check catches an entry that lists less than the manifest", () => {
  const manifest = { secrets: true, env: ["A"], domains: ["a.example"], fs: { read: ["/r"], write: ["/w"] }, exec: ["git"], secret_names: ["S"] };
  assert.deepEqual(askedBeyondEntry(manifest, catalogPermissions(manifest)), []);
  assert.deepEqual(askedBeyondEntry(manifest, { network: true, secrets: true, env: ["A"] }), [
    "secret_names S", "domains a.example", "fs.read /r", "fs.write /w", "program git",
  ]);
  assert.deepEqual(askedBeyondEntry({ fs: { read: ["/w"] } }, { fs: { write: ["/w"] } }), [], "a folder approved for writing covers reading it");
  assert.deepEqual(askedBeyondEntry({ exec: true }, { exec: false }), ["any program"]);
});
