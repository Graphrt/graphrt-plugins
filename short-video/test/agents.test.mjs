/**
 * The ready-made agents (agents/*.yaml, listed in graphrt-agents.json): check the niche, ask, write the script,
 * make the video, ask again, publish privately; every step's config really works with the operations (run here
 * with fake OpenAI and ffmpeg). The generic safety checks are in scripts/test/plugin-agents.test.mjs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { AS_NODE, createFakeFfmpeg, createRoutingFetch, createRunner, openAiRoutes, withFolder } from "./helpers.mjs";

const yaml = await import("yaml").catch(() => null);
const options = { skip: yaml ? false : "npm packages are not installed" };
const pluginFile = (relativePath) => new URL(`../${relativePath}`, import.meta.url);
const { agents } = JSON.parse(await readFile(pluginFile("graphrt-agents.json"), "utf8"));

// What graphrt does with a step's config: a text that is exactly one {{#step.path#}} becomes that value, with its type.
function fill(value, outputs) {
  if (Array.isArray(value)) return value.map((entry) => fill(entry, outputs));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fill(entry, outputs)]));
  const whole = typeof value === "string" ? /^\{\{#([a-z_]+)\.([a-z_.]+)#\}\}$/.exec(value) : null;
  if (!whole) return value;
  return whole[2].split(".").reduce((current, key) => current?.[key], outputs[whole[1]]);
}

function stepArguments(node, outputs) {
  const { id: _id, type: _type, title: _title, on_error: _onError, ...config } = node;
  return fill(config, outputs);
}

test("the agents file lists an English and an Indonesian agent", () => {
  assert.deepEqual(agents.map((agent) => [agent.id, agent.language, agent.workflow]), [["make-short-video", "en", "agents/make-short-video.yaml"], ["buat-video-pendek", "id", "agents/buat-video-pendek.yaml"]]);
});

for (const agent of agents) {
  test(`${agent.id}: checks, asks, writes, renders, asks again, then publishes privately; every step works with the operations`, options, async () => {
    const workflow = yaml.parse(await readFile(pluginFile(agent.workflow), "utf8"));
    assert.equal(workflow.name, agent.id);
    const nodes = new Map(workflow.graph.nodes.map((node) => [node.id, node]));
    const next = (id, handle) => workflow.graph.edges.find((edge) => edge.source === id && edge.handle === handle)?.target;
    const path = ["start"];
    for (const handle of [undefined, undefined, "ok", "make", undefined, undefined, "post", undefined]) path.push(next(path.at(-1), handle));
    assert.deepEqual(path.map((id) => nodes.get(id).type), [
      "start", "short-video.get_niche", "if-else", "human-input", "short-video.generate_script", "short-video.render_video", "human-input", "short-video.publish_video", "template-transform",
    ]);
    // Cancelling either question makes or posts nothing more; every paid or posting step ends in a message on failure.
    assert.equal(nodes.get(next("approve_make", "cancel")).type, "template-transform");
    assert.equal(nodes.get(next("approve_post", "keep")).type, "template-transform");
    for (const step of ["write_script", "make_video", "post_video"]) {
      assert.deepEqual(nodes.get(step).on_error, { strategy: "fail-branch" });
      assert.equal(nodes.get(next(step, "fail-branch")).variables[0].value_selector.join("."), `${step}.error_message`);
    }
    assert.equal(nodes.get("post_video").visibility, "private");
    assert.ok(nodes.get("approve_make").prompt.includes("US$0"));
    assert.ok(nodes.get("approve_post").prompt.includes("{{#make_video.data.path#}}"));
    assert.ok(nodes.get("approve_post").prompt.includes("{{#write_script.data.summary#}}"));
    assert.ok(!JSON.stringify(workflow).includes("llm"), "no model step");
    const startInputs = nodes.get("start").variables.map((variable) => variable.variable);
    // The post_time trigger's event fields start the agent.
    assert.deepEqual(startInputs, ["niche", "topic"]);

    await withFolder(async (folder) => {
      const runOperation = createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl: createRoutingFetch(openAiRoutes()), runProcess: createFakeFfmpeg() });
      const outputs = { start: { niche: nodes.get("start").variables[0].default, topic: "" } };
      for (const step of ["check_niche", "write_script", "make_video", "post_video"]) {
        const node = nodes.get(step);
        outputs[step] = await runOperation(node.type.replace("short-video.", ""), stepArguments(node, outputs), AS_NODE);
      }
      assert.equal(outputs.check_niche.data.problem, "");
      assert.equal(outputs.post_video.data.dry_run, true);
      assert.equal(outputs.post_video.data.visibility, "private");
      assert.equal(outputs.post_video.data.results.length, 3);
    });
  });
}
