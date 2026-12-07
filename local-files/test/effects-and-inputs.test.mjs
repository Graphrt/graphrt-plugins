/**
 * Tool effects, the write opt-in declaration, string-typed inputs and a listing that races a delete.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as realFileSystem } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pluginDefinition } from "../definition.mjs";
import { findToolEffectProblems } from "../../scripts/lib/tool-effects.mjs";
import { AS_NODE, AS_TOOL, withLocalFiles } from "./helpers.mjs";

test("every tool declares effects: reads read, write_file writes, delete_path is node only", () => {
  const effectsByName = Object.fromEntries(pluginDefinition.operations.map((operation) => [operation.name, operation.effects]));
  assert.deepEqual(effectsByName, {
    list_allowed_directories: ["read"],
    stat: ["read"],
    read_file: ["read"],
    list_directory: ["read"],
    search_files: ["read"],
    write_file: ["write"],
    delete_path: undefined,
  });
  assert.equal(pluginDefinition.operations.find((operation) => operation.name === "delete_path").nodeOnly, true);
  assert.deepEqual(findToolEffectProblems(pluginDefinition), []);
  assert.equal(pluginDefinition.minGraphrtVersion, "0.7.0");
});

test("write_file declares its opt-in env so the manifest and checks see the gate", () => {
  assert.equal(pluginDefinition.operations.find((operation) => operation.name === "write_file").toolOptInEnv, "LOCAL_FILES_TOOL_ALLOW_WRITES");
});

test("numbers and booleans that arrive as strings are accepted or refused clearly", async () => {
  await withLocalFiles({}, async ({ runOperation, allowed }) => {
    await writeFile(join(allowed, "a.txt"), "hello world");
    const read = await runOperation("read_file", { path: "a.txt", max_bytes: "5", offset: "1" }, AS_TOOL);
    assert.equal(read.data.content, "ello ");
    assert.equal(read.data.truncated, true);
    await assert.rejects(runOperation("read_file", { path: "a.txt", max_bytes: "lots" }, AS_TOOL), { kind: "invalid_input" });
    await assert.rejects(runOperation("read_file", { path: "a.txt", max_bytes: 0 }, AS_TOOL), { kind: "invalid_input" });
    await assert.rejects(runOperation("read_file", { path: "" }, AS_TOOL), { kind: "invalid_input" });
    await assert.rejects(runOperation("read_file", { path: ["a.txt"] }, AS_TOOL), { kind: "invalid_input" });
    const listing = await runOperation("list_directory", { include_hidden: "true", limit: "1" }, AS_TOOL);
    assert.equal(listing.data.entries.length, 1);
  });
});

test("list_directory skips an entry deleted between readdir and lstat", async () => {
  let vanished = false;
  const fileSystem = {
    ...realFileSystem,
    readdir: realFileSystem.readdir.bind(realFileSystem),
    lstat: async (path) => {
      if (path.endsWith("gone.txt")) {
        vanished = true;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return realFileSystem.lstat(path);
    },
    realpath: realFileSystem.realpath.bind(realFileSystem),
    stat: realFileSystem.stat.bind(realFileSystem),
  };
  await withLocalFiles({ dependencies: { fileSystem } }, async ({ runOperation, allowed }) => {
    await writeFile(join(allowed, "gone.txt"), "x");
    await writeFile(join(allowed, "kept.txt"), "y");
    const listing = await runOperation("list_directory", {}, AS_NODE);
    assert.equal(vanished, true);
    assert.deepEqual(listing.data.entries.map((entry) => entry.name), ["kept.txt"]);
  });
});
