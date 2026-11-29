// Agent tool gate: send_message needs TIKTOK_SHOP_TOOL_ALLOW_SEND=1 and the conversation id in
// TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST. Workflow nodes are never limited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pluginDefinition } from "../definition.mjs";
import { buildManifest } from "../lib/shared/operations.mjs";
import { TEST_ENVIRONMENT, tiktokShopOk, runExpectingError, runWithResponses } from "./helpers.mjs";

const ARGS = { conversation_id: "576486316948490001", text: "Halo kak" };
const OPT_IN = { ...TEST_ENVIRONMENT, TIKTOK_SHOP_TOOL_ALLOW_SEND: "1" };
const isPermissionDenied = (pattern) => (error) => error.kind === "permission_denied" && pattern.test(error.message);

test("send_message as a tool is refused without TIKTOK_SHOP_TOOL_ALLOW_SEND=1, before any request", async () => {
  const environment = { ...TEST_ENVIRONMENT, TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST: "576486316948490001" };
  const { error, calls } = await runExpectingError("send_message", ARGS, [tiktokShopOk()], environment, "tool");
  assert.ok(isPermissionDenied(/TIKTOK_SHOP_TOOL_ALLOW_SEND=1/)(error), error.message);
  assert.equal(calls.length, 0);
});

test("send_message as a tool is refused while TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST is unset or misses the conversation", async () => {
  for (const environment of [OPT_IN, { ...OPT_IN, TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST: "576486316948490002, 5764863169484900019" }]) {
    const { error, calls } = await runExpectingError("send_message", ARGS, [tiktokShopOk()], environment, "tool");
    assert.ok(isPermissionDenied(/TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST/)(error), error.message);
    assert.equal(calls.length, 0);
  }
});

test("send_message as a tool runs with the opt-in and the conversation in the allowlist; as a node it needs neither", async () => {
  const environment = { ...OPT_IN, TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST: "576486316948490002, 576486316948490001" };
  const { calls } = await runWithResponses("send_message", ARGS, [tiktokShopOk()], environment, "tool");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  const { calls: nodeCalls } = await runWithResponses("send_message", ARGS, [tiktokShopOk()], TEST_ENVIRONMENT, "node");
  assert.equal(nodeCalls.length, 1);
});

test("a malformed conversation_id is still invalid_input for a tool, and the tool description names both envs", async () => {
  const environment = { ...OPT_IN, TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST: "576486316948490001" };
  const { error } = await runExpectingError("send_message", { ...ARGS, conversation_id: "not-a-number" }, [tiktokShopOk()], environment, "tool");
  assert.equal(error.kind, "invalid_input");
  const tool = buildManifest(pluginDefinition).tools.find((candidate) => candidate.name === "send_message");
  assert.match(tool.description, /TIKTOK_SHOP_TOOL_ALLOW_SEND=1 and every recipient is in TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST/);
});

test("manifest passes the opt-in and the allowlist env through", () => {
  const { env } = buildManifest(pluginDefinition).permissions;
  assert.ok(env.includes("TIKTOK_SHOP_TOOL_ALLOW_SEND") && env.includes("TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST"), env.join(", "));
});
