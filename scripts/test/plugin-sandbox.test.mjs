import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, findSharedPlugins } from "../plugins.mjs";
import { DISPLAY_MIN_GRAPHRT_VERSION, SANDBOX_MIN_GRAPHRT_VERSION, sandboxPermissionsFor, withSandboxPermissions } from "../lib/plugin-sandbox.mjs";
import { compareGraphrtVersions, folderGrantName, withFolderAliases } from "../../shared/lib/operations.mjs";
import { defineRestPlugin } from "../../shared/lib/rest-plugin.mjs";

// The only absolute folders a manifest may read besides the ones a person grants: parts of /sys Chromium's GPU process cannot start without, for one plugin.
// Never /proc (graphrt narrows it itself and an explicit grant would undo that), never a folder to write.
const ABSOLUTE_READS = { "browser-automation": ["/sys/devices", "/sys/bus"] };
const op = { name: "list_items", title: "List items", description: "List the items of the account", path: "/v1/items" };
const rest = (extra = {}) => defineRestPlugin({
  name: "acme", version: "0.1.0", description: "Acme: list the items of the account", baseUrl: "https://api.acme.com",
  auth: { type: "bearer", env: "ACME_TOKEN" }, operations: [op], ...extra,
});

test("a REST plugin with one fixed host declares that host, no programs and no folders", () => {
  assert.deepEqual(sandboxPermissionsFor(rest()), { domains: ["api.acme.com"], exec: false });
});

test("a base URL with a port keeps it, and a host the plugin names itself is added", () => {
  assert.deepEqual(sandboxPermissionsFor(rest({ baseUrl: "https://api.acme.com:8443" })).domains, ["api.acme.com:8443"]);
  assert.deepEqual(sandboxPermissionsFor(rest({ operations: [{ ...op, baseUrl: "https://upload.acme.com" }] })).domains, ["api.acme.com", "upload.acme.com"]);
});

test("a plugin that can reach hosts it cannot name in advance declares no domains, and keeps the network open", () => {
  const dynamic = rest({ baseUrl: (environment) => `https://${environment.ACME_REGION}.acme.com`, allowedHostSuffix: ".acme.com" });
  assert.deepEqual(sandboxPermissionsFor(dynamic), { exec: false });
  const downloads = rest({ operations: [{ ...op, download: { saveTo: { urlPaths: ["[].url"], envDir: "ACME_REPORT_DIR" } } }] });
  assert.equal(sandboxPermissionsFor(downloads).domains, undefined, "result URLs can be any host");
  const upload = rest({
    operations: [{ name: "upload", title: "Upload", description: "Upload a file to the account", method: "POST", write: "unsafe", path: "/files", bodyMode: "multipart",
      multipart: { fileDirEnv: "ACME_UPLOAD_DIR" }, params: { file: { in: "body", type: "string", file: true, required: true } } }],
  });
  assert.equal(sandboxPermissionsFor(upload).domains, undefined, "a file can be an https URL of any host");
});

test("the folders of uploads and downloads are the ones the person's environment names", () => {
  const plugin = rest({
    operations: [
      { name: "upload", title: "Upload", description: "Upload a file to the account", method: "POST", write: "unsafe", path: "/files", bodyMode: "multipart",
        multipart: { fileDirEnv: "ACME_UPLOAD_DIR" }, params: { file: { in: "body", type: "string", file: true, required: true } } },
      { ...op, name: "export", download: { saveTo: { urlPaths: ["[].url"], envDir: "ACME_REPORT_DIR" } } },
    ],
  });
  assert.deepEqual(sandboxPermissionsFor(plugin).fs, { read: ["${GRAPHRT_PLUGIN_ACME__UPLOAD_DIR}"], write: ["${GRAPHRT_PLUGIN_ACME__REPORT_DIR}"] });
});

test("OAuth adds the host of the token URL", () => {
  const plugin = rest({ auth: { type: "oauth2", grant: "refresh_token", refreshTokenEnv: "ACME_REFRESH_TOKEN", tokenUrl: "https://auth.acme.com/oauth/token", scope: "items", clientIdEnv: "ACME_CLIENT_ID", clientSecretEnv: "ACME_CLIENT_SECRET", refreshTokenEnv: "ACME_REFRESH_TOKEN" } });
  assert.deepEqual(sandboxPermissionsFor(plugin).domains, ["api.acme.com", "auth.acme.com"]);
});

test("a definition states its own declarations, and they are checked", () => {
  const own = { name: "tool", sandbox: { exec: ["ffmpeg"], fs: { read: ["/srv/in"], write: ["${OUT_DIR}"] } } };
  assert.deepEqual(sandboxPermissionsFor(own), { fs: { read: ["/srv/in"], write: ["${OUT_DIR}"] }, exec: ["ffmpeg"] });
  assert.throws(() => sandboxPermissionsFor({ name: "x", sandbox: { exec: "yes" } }), /exec must be/);
  assert.throws(() => sandboxPermissionsFor({ name: "x", sandbox: { domain: [] } }), /unknown keys/);
  assert.deepEqual(sandboxPermissionsFor({ name: "x", sandbox: { display: true, exec: ["${X_DIR}/chromium*-*"] } }), { exec: ["${X_DIR}/chromium*-*"], display: true });
  assert.throws(() => sandboxPermissionsFor({ name: "x", sandbox: { display: false } }), /display must be true/);
  assert.throws(() => sandboxPermissionsFor({ name: "x", sandbox: { domains: [""] } }), /non-empty strings/);
});

test("a plugin nobody has looked at declares nothing", () => {
  assert.equal(sandboxPermissionsFor({ name: "custom", operations: [] }), null);
  const manifest = { name: "custom", version: "1.0.0", description: "d", license: "Apache-2.0", permissions: { network: true } };
  assert.equal(withSandboxPermissions(manifest, { name: "custom" }, compareGraphrtVersions), manifest);
});

test("declaring raises the minimum graphrt version, because an older graphrt refuses the keys", () => {
  const manifest = { name: "acme", version: "0.1.0", description: "d", min_graphrt_version: "0.7.0", license: "Apache-2.0", permissions: { network: true, env: [] } };
  const declared = withSandboxPermissions(manifest, rest(), compareGraphrtVersions);
  assert.equal(declared.min_graphrt_version, SANDBOX_MIN_GRAPHRT_VERSION);
  assert.deepEqual(declared.permissions, { network: true, env: [], domains: ["api.acme.com"], exec: false });
  const newer = withSandboxPermissions({ ...manifest, min_graphrt_version: "0.20.0" }, rest(), compareGraphrtVersions);
  assert.equal(newer.min_graphrt_version, "0.20.0", "a higher floor stays");
  assert.deepEqual(Object.keys(withSandboxPermissions({ ...manifest, min_graphrt_version: undefined }, rest(), compareGraphrtVersions)).slice(0, 5), ["name", "version", "description", "min_graphrt_version", "license"]);
});

test("every declaration in the generated manifests is well formed and names a variable the plugin is told", () => {
  let declared = 0;
  for (const directory of findSharedPlugins()) {
    const manifest = JSON.parse(readFileSync(join(directory, "graphrt-plugin.json"), "utf8"));
    const permissions = manifest.permissions;
    if (permissions.domains === undefined && permissions.fs === undefined && permissions.exec === undefined) continue;
    declared += 1;
    assert.ok(compareGraphrtVersions(manifest.min_graphrt_version, SANDBOX_MIN_GRAPHRT_VERSION) >= 0, `${manifest.name}: declares permissions, so it needs graphrt ${SANDBOX_MIN_GRAPHRT_VERSION}`);
    for (const entry of permissions.domains ?? []) assert.match(entry, /^(\*\.)?[a-z0-9.-]+(:\d+)?$/, `${manifest.name}: domain ${entry}`);
    for (const path of [...(permissions.fs?.read ?? []), ...(permissions.fs?.write ?? [])]) {
      const variable = /^\$\{([A-Z0-9_]+)\}(\/.*)?$/.exec(path)?.[1];
      if (path.startsWith("${")) assert.ok(permissions.env.includes(variable), `${manifest.name}: ${path} is not in permissions.env`);
    }
    if (permissions.domains) assert.equal(permissions.network, true, `${manifest.name}: domains without network`);
  }
  assert.ok(declared > 50, `only ${declared} plugins declare permissions`);
});

test("no declared manifest reads or writes a file at a path it was not given", () => {
  // The REST layer's file features go through the folders of their environment variables, which the declaration names.
  for (const directory of findSharedPlugins()) {
    const manifest = JSON.parse(readFileSync(join(directory, "graphrt-plugin.json"), "utf8"));
    for (const path of manifest.permissions.fs?.read ?? []) assert.ok(path.startsWith("${") || (ABSOLUTE_READS[manifest.name] ?? []).includes(path), `${manifest.name}: reads ${path}`);
    for (const path of manifest.permissions.fs?.write ?? []) assert.ok(path.startsWith("${"), `${manifest.name}: writes ${path}`);
  }
  assert.ok(REPO_ROOT.length > 0);
});

test("the grant of a folder is a variable in graphrt's namespace with the plugin's name and a double underscore", () => {
  assert.equal(folderGrantName("acme", "ACME_UPLOAD_DIR"), "GRAPHRT_PLUGIN_ACME__UPLOAD_DIR");
  assert.equal(folderGrantName("openai-audio", "OPENAI_AUDIO_UPLOAD_DIR"), "GRAPHRT_PLUGIN_OPENAI_AUDIO__UPLOAD_DIR");
  assert.equal(folderGrantName("luma-ai", "LUMA_OUTPUT_DIR"), "GRAPHRT_PLUGIN_LUMA_AI__LUMA_OUTPUT_DIR");
  // A variable of another program never becomes a grant that is not the plugin's: the plugin name is always in it.
  assert.equal(folderGrantName("azure", "AZURE_CONFIG_DIR"), "GRAPHRT_PLUGIN_AZURE__CONFIG_DIR");
  assert.equal(folderGrantName("acme", "NVM_DIR"), "GRAPHRT_PLUGIN_ACME__NVM_DIR");
  // Names that would not map to one prefix, and a variable that is not a folder.
  for (const name of ["my_plugin", "a--b", "-a", "a-", "Upper", ""]) assert.throws(() => folderGrantName(name, "X_DIR"), /cannot have a folder variable/, name);
  assert.throws(() => folderGrantName("acme", "ACME_UPLOAD"), /must end in _DIR/);
});

test("a plugin whose name begins with another's has a grant that the other's does not begin with", () => {
  // The pairs of the official plugins: with one `_` after the name, `openai` would read the folder of `openai-audio`.
  const pairs = [["openai", "openai-audio"], ["openai", "openai-images"], ["dropbox", "dropbox-sign"], ["replicate", "replicate-video"], ["acme", "acme-files"]];
  for (const [short, long] of pairs) {
    const shortGrant = folderGrantName(short, `${short.toUpperCase()}_UPLOAD_DIR`);
    const longGrant = folderGrantName(long, `${long.toUpperCase().replaceAll("-", "_")}_UPLOAD_DIR`);
    const shortPrefix = shortGrant.slice(0, shortGrant.indexOf("__") + 2);
    assert.ok(!longGrant.startsWith(shortPrefix), `${long} takes the prefix of ${short}`);
    assert.notEqual(shortGrant, longGrant);
    // The control: the single `_` shape of before did collide.
    const oldLong = `GRAPHRT_PLUGIN_${long.toUpperCase().replaceAll("-", "_")}_UPLOAD_DIR`;
    assert.ok(oldLong.startsWith(`GRAPHRT_PLUGIN_${short.toUpperCase()}_`), `${short} ${long}`);
  }
});

test("the plugin reads the variable it always read, filled from the grant when it is not set", () => {
  const plugin = rest({
    operations: [{ name: "upload", title: "Upload", description: "Upload a file to the account", method: "POST", write: "unsafe", path: "/files", bodyMode: "multipart",
      multipart: { fileDirEnv: "ACME_UPLOAD_DIR" }, params: { file: { in: "body", type: "string", file: true, required: true } } }],
  });
  assert.equal(withFolderAliases(plugin, { GRAPHRT_PLUGIN_ACME__UPLOAD_DIR: "/srv/in" }).ACME_UPLOAD_DIR, "/srv/in");
  // The variable that was always used wins, and nothing is invented when neither is set.
  assert.equal(withFolderAliases(plugin, { ACME_UPLOAD_DIR: "/old", GRAPHRT_PLUGIN_ACME__UPLOAD_DIR: "/srv/in" }).ACME_UPLOAD_DIR, "/old");
  assert.equal(withFolderAliases(plugin, {}).ACME_UPLOAD_DIR, undefined);
  const environment = { A: "1" };
  assert.equal(withFolderAliases(rest(), environment), environment, "a plugin without folders gets its environment as it is");
});

test("every folder variable of a manifest is in graphrt's namespace and names the plugin, as graphrt requires", () => {
  for (const directory of findSharedPlugins()) {
    const manifest = JSON.parse(readFileSync(join(directory, "graphrt-plugin.json"), "utf8"));
    const own = `GRAPHRT_PLUGIN_${manifest.name.toUpperCase().replaceAll("-", "_")}__`;
    for (const path of [...(manifest.permissions.fs?.read ?? []), ...(manifest.permissions.fs?.write ?? [])]) {
      if ((ABSOLUTE_READS[manifest.name] ?? []).includes(path)) continue;
      const variable = /^\$\{([A-Z0-9_]+)\}/.exec(path)?.[1];
      assert.ok(variable?.startsWith(own) && variable.endsWith("_DIR"), `${manifest.name}: ${path}`);
    }
  }
});

test("no manifest reads /proc or all of /sys, and exec never names a program by absolute path", () => {
  for (const directory of findSharedPlugins()) {
    const manifest = JSON.parse(readFileSync(join(directory, "graphrt-plugin.json"), "utf8"));
    for (const path of [...(manifest.permissions.fs?.read ?? []), ...(manifest.permissions.fs?.write ?? [])]) {
      assert.ok(!/^\/(proc|sys)?\/?$/.test(path) && !path.startsWith("/proc"), `${manifest.name}: ${path}`);
    }
    if (Array.isArray(manifest.permissions.exec)) for (const entry of manifest.permissions.exec) assert.ok(!entry.startsWith("/"), `${manifest.name}: exec ${entry}`);
  }
});

test("an exec folder pattern with `*` needs graphrt 0.18.0 even without a window", () => {
  const manifest = { name: "win", version: "1.0.0", description: "d", min_graphrt_version: "0.7.0", license: "Apache-2.0", permissions: { network: true, env: [] } };
  const patterned = withSandboxPermissions(manifest, { name: "win", sandbox: { exec: ["${WIN_DIR}/chromium*-*"] } }, compareGraphrtVersions);
  assert.equal(patterned.min_graphrt_version, DISPLAY_MIN_GRAPHRT_VERSION);
  const plain = withSandboxPermissions(manifest, { name: "win", sandbox: { exec: ["${WIN_DIR}/tool"] } }, compareGraphrtVersions);
  assert.equal(plain.min_graphrt_version, SANDBOX_MIN_GRAPHRT_VERSION);
});

test("a plugin that opens windows needs graphrt 0.18.0, the first with `permissions.display`", () => {
  const manifest = { name: "win", version: "1.0.0", description: "d", min_graphrt_version: "0.7.0", license: "Apache-2.0", permissions: { network: true, env: [] } };
  const own = { name: "win", sandbox: { display: true, exec: false } };
  assert.equal(withSandboxPermissions(manifest, own, compareGraphrtVersions).min_graphrt_version, DISPLAY_MIN_GRAPHRT_VERSION);
  assert.equal(withSandboxPermissions(manifest, own, compareGraphrtVersions).permissions.display, true);
  assert.equal(withSandboxPermissions(manifest, { name: "win", sandbox: { exec: false } }, compareGraphrtVersions).min_graphrt_version, SANDBOX_MIN_GRAPHRT_VERSION, "without a window the older floor stays");
});
