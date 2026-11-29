// Agent tool gate: sellerchat_send_message needs SHOPEE_TOOL_ALLOW_SEND=1 and the buyer user id (to_id) in
// SHOPEE_TOOL_RECIPIENT_ALLOWLIST. Workflow nodes are never limited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pluginDefinition } from "../definition.mjs";
import { buildManifest } from "../lib/shared/operations.mjs";
import { TEST_ENVIRONMENT, shopeeOk, runExpectingError, runWithResponses } from "./helpers.mjs";

const ARGS = { to_id: "556677", text: "Halo kak" };
const OPT_IN = { ...TEST_ENVIRONMENT, SHOPEE_TOOL_ALLOW_SEND: "1" };
const isPermissionDenied = (pattern) => (error) => error.kind === "permission_denied" && pattern.test(error.message);

test("sellerchat_send_message as a tool is refused without SHOPEE_TOOL_ALLOW_SEND=1, before any request", async () => {
  const environment = { ...TEST_ENVIRONMENT, SHOPEE_TOOL_RECIPIENT_ALLOWLIST: "556677" };
  const { error, calls } = await runExpectingError("sellerchat_send_message", ARGS, [shopeeOk()], environment, "tool");
  assert.ok(isPermissionDenied(/SHOPEE_TOOL_ALLOW_SEND=1/)(error), error.message);
  assert.equal(calls.length, 0);
});

test("sellerchat_send_message as a tool is refused while SHOPEE_TOOL_RECIPIENT_ALLOWLIST is unset or misses the buyer", async () => {
  for (const environment of [OPT_IN, { ...OPT_IN, SHOPEE_TOOL_RECIPIENT_ALLOWLIST: "112233, 5566779" }]) {
    const { error, calls } = await runExpectingError("sellerchat_send_message", ARGS, [shopeeOk()], environment, "tool");
    assert.ok(isPermissionDenied(/SHOPEE_TOOL_RECIPIENT_ALLOWLIST/)(error), error.message);
    assert.equal(calls.length, 0);
  }
});

test("sellerchat_send_message as a tool runs with the opt-in and the buyer in the allowlist; as a node it needs neither", async () => {
  const environment = { ...OPT_IN, SHOPEE_TOOL_RECIPIENT_ALLOWLIST: "112233, 556677" };
  const { calls } = await runWithResponses("sellerchat_send_message", ARGS, [shopeeOk()], environment, "tool");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  const { calls: nodeCalls } = await runWithResponses("sellerchat_send_message", ARGS, [shopeeOk()], TEST_ENVIRONMENT, "node");
  assert.equal(nodeCalls.length, 1);
});

test("a malformed to_id is still invalid_input for a tool, and the tool description names both envs", async () => {
  const environment = { ...OPT_IN, SHOPEE_TOOL_RECIPIENT_ALLOWLIST: "556677" };
  const { error } = await runExpectingError("sellerchat_send_message", { ...ARGS, to_id: "not-a-number" }, [shopeeOk()], environment, "tool");
  assert.equal(error.kind, "invalid_input");
  const tool = buildManifest(pluginDefinition).tools.find((candidate) => candidate.name === "sellerchat_send_message");
  assert.match(tool.description, /SHOPEE_TOOL_ALLOW_SEND=1 and every recipient is in SHOPEE_TOOL_RECIPIENT_ALLOWLIST/);
});

test("manifest passes the opt-in and the allowlist env through", () => {
  const { env } = buildManifest(pluginDefinition).permissions;
  assert.ok(env.includes("SHOPEE_TOOL_ALLOW_SEND") && env.includes("SHOPEE_TOOL_RECIPIENT_ALLOWLIST"), env.join(", "));
});
