// Agent tool gates: comments, replies, comment edits and live chat messages need YOUTUBE_TOOL_ALLOW_SEND=1 as tools, update_video_metadata and set_comment_moderation_status
// YOUTUBE_TOOL_ALLOW_EDIT=1, and delete_video and delete_comment are node only. Workflow nodes are never limited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pluginDefinition } from "../definition.mjs";
import { buildManifest } from "../lib/shared/operations.mjs";
import { TEST_ENVIRONMENT, runWithResponses } from "./helpers.mjs";

const EXISTING_VIDEO = { body: { items: [{ id: "v1", snippet: { title: "Old", categoryId: "22" } }] } };
const SEND_ENV = "YOUTUBE_TOOL_ALLOW_SEND";
const EDIT_ENV = "YOUTUBE_TOOL_ALLOW_EDIT";
// Each case: operation, arguments, the opt-in env it needs, canned responses for a run that goes through.
const GATED_CASES = [
  ["post_comment", { video_id: "v1", text: "Nice" }, SEND_ENV, [{ body: {} }]],
  ["reply_to_comment", { parent_id: "c1", text: "Thanks" }, SEND_ENV, [{ body: {} }]],
  ["update_comment", { comment_id: "c2", text: "Edited" }, SEND_ENV, [{ body: {} }]],
  ["send_live_chat_message", { live_chat_id: "chat1", text: "Hello chat" }, SEND_ENV, [{ body: {} }]],
  ["update_video_metadata", { video_id: "v1", video_title: "New title" }, EDIT_ENV, [EXISTING_VIDEO, { body: {} }]],
  ["set_comment_moderation_status", { comment_ids: ["c1"], moderation_status: "published" }, EDIT_ENV, [{ status: 204 }]],
];
const NODE_ONLY_CASES = [
  ["delete_video", { video_id: "v1" }],
  ["delete_comment", { comment_id: "c2" }],
];

async function runCapturing(operationName, args, responses, environment, source) {
  try {
    return { ...(await runWithResponses(operationName, args, responses, environment, source)), error: undefined };
  } catch (error) {
    return { error, calls: [] };
  }
}

for (const [operationName, args, optInEnv, responses] of GATED_CASES) {
  const otherEnv = optInEnv === SEND_ENV ? EDIT_ENV : SEND_ENV;

  test(`${operationName} as a tool is refused without ${optInEnv}=1 (the other opt-in does not count), before any request`, async () => {
    for (const environment of [TEST_ENVIRONMENT, { ...TEST_ENVIRONMENT, [otherEnv]: "1" }, { ...TEST_ENVIRONMENT, [optInEnv]: "true" }]) {
      const { error } = await runCapturing(operationName, args, responses, environment, "tool");
      assert.equal(error?.kind, "permission_denied", JSON.stringify(Object.keys(environment)));
      assert.match(error.message, new RegExp(`${optInEnv}=1`));
    }
  });

  test(`${operationName} as a tool runs with ${optInEnv}=1; as a node it needs no opt-in`, async () => {
    const { calls } = await runWithResponses(operationName, args, responses, { ...TEST_ENVIRONMENT, [optInEnv]: "1" }, "tool");
    assert.ok(calls.length >= 1);
    const { calls: nodeCalls } = await runWithResponses(operationName, args, responses, TEST_ENVIRONMENT, "node");
    assert.equal(nodeCalls.length, calls.length);
  });
}

test("gated tools say which opt-in they need", () => {
  const tools = new Map(buildManifest(pluginDefinition).tools.map((tool) => [tool.name, tool]));
  for (const [operationName, , optInEnv] of GATED_CASES) assert.match(tools.get(operationName).description, new RegExp(`as an agent tool only when ${optInEnv}=1`), operationName);
});

test("deletes are node only: not tools, refused as tools even with both opt-ins, fine as nodes", async () => {
  const manifest = buildManifest(pluginDefinition);
  const bothOptIns = { ...TEST_ENVIRONMENT, [SEND_ENV]: "1", [EDIT_ENV]: "1" };
  for (const [operationName, args] of NODE_ONLY_CASES) {
    assert.ok(!manifest.tools.some((tool) => tool.name === operationName), operationName);
    assert.ok(manifest.nodes.some((node) => node.kind === `${pluginDefinition.name}.${operationName}`), operationName);
    const { error } = await runCapturing(operationName, args, [{ status: 204 }], bothOptIns, "tool");
    assert.ok(error, `${operationName} ran as a tool`);
    const { calls } = await runWithResponses(operationName, args, [{ status: 204 }], TEST_ENVIRONMENT, "node");
    assert.equal(calls.length, 1, operationName);
  }
});

test("manifest passes both opt-in envs through", () => {
  const { env } = buildManifest(pluginDefinition).permissions;
  assert.ok(env.includes(SEND_ENV) && env.includes(EDIT_ENV), env.join(", "));
});
