// Copied from shared/optional into the plugins that shared/optional/plugins.json names (npm run sync).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { directoriesOrProjectFolder, projectFolderOf } from "../lib/project-folder.mjs";

const root = resolve("/srv/report");
const existing = (paths) => (path) => paths.includes(path);

test("the project folder is the nearest folder with a graphrt.yaml at or above the workflow folder", () => {
  const exists = existing([join(root, "graphrt.yaml")]);
  assert.equal(projectFolderOf(join(root, "workflows"), exists), root);
  assert.equal(projectFolderOf(join(root, "workflows", "nested"), exists), root);
  assert.equal(projectFolderOf(root, exists), root);
});

test("graphrt.yml counts as a project config too", () => {
  assert.equal(projectFolderOf(join(root, "workflows"), existing([join(root, "graphrt.yml")])), root);
});

test("without a graphrt.yaml the project folder is the workflow folder", () => {
  assert.equal(projectFolderOf(join(root, "workflows"), existing([])), join(root, "workflows"));
});

test("configured directories win over the project folder", () => {
  const configured = [resolve("/data/in")];
  assert.deepEqual(directoriesOrProjectFolder(configured, join(root, "workflows"), existing([join(root, "graphrt.yaml")])), configured);
});

test("a call without a workflow folder (an agent tool call) gets no default directory", () => {
  assert.deepEqual(directoriesOrProjectFolder([], null, existing([])), []);
  assert.deepEqual(directoriesOrProjectFolder([], "relative/folder", existing([])), []);
});

test("a workflow node without configured directories gets its project folder", () => {
  assert.deepEqual(directoriesOrProjectFolder([], join(root, "workflows"), existing([join(root, "graphrt.yaml")])), [root]);
});
