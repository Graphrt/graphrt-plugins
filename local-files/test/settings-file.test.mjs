/**
 * graphrt-settings.json: what graphrt Desktop shows for each setting. Nothing is required (the plugin works
 * without any of them), and every default is the one the plugin itself uses.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pluginDefinition } from "../definition.mjs";
import { buildManifest } from "../lib/shared/operations.mjs";
import { readLocalFilesSettings } from "../lib/settings.mjs";

async function declaredSettings() {
  const { settings } = JSON.parse(await readFile(new URL("../graphrt-settings.json", import.meta.url), "utf8"));
  return Object.fromEntries(settings.map((setting) => [setting.name, setting]));
}

test("graphrt-settings.json declares every variable of the manifest and none is required", async () => {
  const byName = await declaredSettings();
  assert.deepEqual(Object.keys(byName).sort(), [...buildManifest(pluginDefinition).permissions.env].sort());
  assert.deepEqual(Object.values(byName).filter((setting) => setting.required).map((setting) => setting.name), []);
});

test("graphrt-settings.json: the allowed folders are an optional folder list, the limits are numbers", async () => {
  const byName = await declaredSettings();
  assert.equal(byName.LOCAL_FILES_ALLOWED_DIRS.kind, "folder");
  assert.equal(byName.LOCAL_FILES_ALLOWED_DIRS.multiple, true);
  for (const name of ["LOCAL_FILES_MAX_READ_BYTES", "LOCAL_FILES_MAX_WRITE_BYTES", "LOCAL_FILES_MAX_SEARCH_FILES"]) {
    assert.equal(byName[name].kind, "number", name);
  }
});

test("graphrt-settings.json: each default is the value the plugin uses when the setting is empty", async () => {
  const byName = await declaredSettings();
  const defaults = readLocalFilesSettings({});
  assert.equal(byName.LOCAL_FILES_MAX_READ_BYTES.default, defaults.maxReadBytes);
  assert.equal(byName.LOCAL_FILES_MAX_WRITE_BYTES.default, defaults.maxWriteBytes);
  assert.equal(byName.LOCAL_FILES_MAX_SEARCH_FILES.default, defaults.maxSearchFiles);
  assert.equal(defaults.toolWritesAllowed, false);
  assert.equal(readLocalFilesSettings({ LOCAL_FILES_TOOL_ALLOW_WRITES: byName.LOCAL_FILES_TOOL_ALLOW_WRITES.default }).toolWritesAllowed, false);
});
