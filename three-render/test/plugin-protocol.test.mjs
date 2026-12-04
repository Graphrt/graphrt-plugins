// plugin.mjs over the real stdio protocol: the manifest's tools, a node call, an error, and a real render when possible.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { SKIP_WITHOUT_RENDERER } from "./helpers.mjs";

function startPlugin(env) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "..", "plugin.mjs")], { stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH, ...env } });
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  let nextId = 1;
  const call = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return { call, stop: () => child.stdin.end() };
}

test("the plugin lists its three tools and answers list_templates as a node and as a tool", async () => {
  const plugin = startPlugin({});
  try {
    const init = await plugin.call("initialize", { protocol_version: 1 });
    assert.deepEqual(init.result.tools.map((tool) => tool.name), ["list_templates", "render_scene", "render_preview"]);
    const node = await plugin.call("node.run", { kind: "three-render.list_templates", request_id: "r1", config: {} });
    assert.deepEqual(node.result.outputs.data.templates.map((template) => template.id), ["logo-reveal", "product-spin", "text-3d"]);
    const tool = await plugin.call("tool.call", { name: "list_templates", arguments: {} });
    assert.ok(tool.result, JSON.stringify(tool));
    const bad = await plugin.call("tool.call", { name: "render_scene", arguments: { scene: { template: "text-3d" } } });
    assert.equal(bad.error.data.kind, "setup_required", "no output folder is configured");
  } finally {
    plugin.stop();
  }
});

test("a render through the stdio protocol writes a video", { skip: SKIP_WITHOUT_RENDERER, timeout: 120000 }, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "graphrt-three-protocol-")));
  await mkdir(join(base, "out"));
  const plugin = startPlugin({ THREE_RENDER_OUTPUT_DIR: join(base, "out") });
  try {
    await plugin.call("initialize", { protocol_version: 1 });
    const node = await plugin.call("node.run", {
      kind: "three-render.render_scene", request_id: "r2",
      config: { scene: { template: "logo-reveal", duration: 0.5, fps: 10, width: 180, height: 320 }, format: "mp4" },
    });
    assert.equal(node.result.outputs.data.frames, 5, JSON.stringify(node));
    assert.equal((await readdir(join(base, "out"))).length, 1);
  } finally {
    plugin.stop();
    await rm(base, { recursive: true, force: true });
  }
});
