// Agent tool gates: sends, forwards and edits need TELEGRAM_TOOL_ALLOW_SEND=1 and the target chat in
// TELEGRAM_TOOL_RECIPIENT_ALLOWLIST; delete_message is node only. Workflow nodes are never limited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pluginDefinition } from "../definition.mjs";
import { buildManifest } from "../lib/shared/operations.mjs";
import { BOT_PATH, SEND_ALLOWED_ENVIRONMENT, TEST_ENVIRONMENT, okResponse, runExpectingFailure, runWithResponses } from "./helpers.mjs";

const GATED_CALLS = [
  ["send_message", { chat_id: "1", text: "halo" }, "sendMessage"],
  ["send_photo", { chat_id: "1", photo: "https://img.test/a.jpg" }, "sendPhoto"],
  ["send_document", { chat_id: "1", document: "https://files.test/a.pdf" }, "sendDocument"],
  ["forward_message", { chat_id: "1", from_chat_id: "99", message_id: 5 }, "forwardMessage"],
  ["edit_message_text", { chat_id: "1", message_id: 5, text: "baru" }, "editMessageText"],
];
const OPT_IN_ONLY = { ...TEST_ENVIRONMENT, TELEGRAM_TOOL_ALLOW_SEND: "1" };

for (const [operationName, args, botMethod] of GATED_CALLS) {
  test(`${operationName} as a tool is refused without TELEGRAM_TOOL_ALLOW_SEND=1, before any request`, async () => {
    const { error, calls } = await runExpectingFailure(operationName, args, [okResponse()]);
    assert.equal(error.kind, "permission_denied");
    assert.match(error.message, /TELEGRAM_TOOL_ALLOW_SEND=1/);
    assert.equal(calls.length, 0);
  });

  test(`${operationName} as a tool is refused while TELEGRAM_TOOL_RECIPIENT_ALLOWLIST is unset or misses the chat`, async () => {
    for (const environment of [OPT_IN_ONLY, { ...OPT_IN_ONLY, TELEGRAM_TOOL_RECIPIENT_ALLOWLIST: "2, @other_chan" }]) {
      const { error, calls } = await runExpectingFailure(operationName, args, [okResponse()], { environment });
      assert.equal(error.kind, "permission_denied");
      assert.match(error.message, /TELEGRAM_TOOL_RECIPIENT_ALLOWLIST/);
      assert.equal(calls.length, 0);
    }
  });

  test(`${operationName} as a tool runs with the opt-in and the chat in the allowlist; as a node it needs neither`, async () => {
    const { calls } = await runWithResponses(operationName, args, [okResponse({ message_id: 1 })], { environment: SEND_ALLOWED_ENVIRONMENT });
    assert.equal(calls[0].path, `${BOT_PATH}/${botMethod}`);
    const { calls: nodeCalls } = await runWithResponses(operationName, args, [okResponse({ message_id: 1 })], { source: "node" });
    assert.equal(nodeCalls.length, 1);
  });
}

test("a numeric chat id matches its allowlist entry; a forward is checked against the target chat", async () => {
  const environment = { ...OPT_IN_ONLY, TELEGRAM_TOOL_RECIPIENT_ALLOWLIST: "-1001234567890" };
  const { calls } = await runWithResponses("send_message", { chat_id: -1001234567890, text: "hi" }, [okResponse({ message_id: 1 })], { environment });
  assert.equal(calls[0].json.chat_id, "-1001234567890");
  const { error } = await runExpectingFailure("forward_message", { chat_id: "77", from_chat_id: "-1001234567890", message_id: 5 }, [okResponse()], { environment });
  assert.equal(error.kind, "permission_denied");
});

test("agent tools cannot edit inline messages, which name no chat to check", async () => {
  const { error, calls } = await runExpectingFailure("edit_message_text", { inline_message_id: "AAA", text: "new" }, [okResponse()], { environment: SEND_ALLOWED_ENVIRONMENT });
  assert.equal(error.kind, "permission_denied");
  assert.match(error.message, /inline/);
  assert.equal(calls.length, 0);
});

test("delete_message is node only: not a tool, refused as a tool even with the opt-in, fine as a node", async () => {
  const manifest = buildManifest(pluginDefinition);
  assert.ok(!manifest.tools.some((tool) => tool.name === "delete_message"));
  const { calls } = await runExpectingFailure("delete_message", { chat_id: "1", message_id: 5 }, [okResponse()], { environment: SEND_ALLOWED_ENVIRONMENT });
  assert.equal(calls.length, 0);
  const { calls: nodeCalls } = await runWithResponses("delete_message", { chat_id: "1", message_id: 5 }, [okResponse()], { source: "node" });
  assert.equal(nodeCalls[0].path, `${BOT_PATH}/deleteMessage`);
});

test("tool descriptions name the opt-in and the allowlist", () => {
  const tools = new Map(buildManifest(pluginDefinition).tools.map((tool) => [tool.name, tool]));
  for (const [operationName] of GATED_CALLS) {
    assert.match(tools.get(operationName).description, /TELEGRAM_TOOL_ALLOW_SEND=1 and every recipient is in TELEGRAM_TOOL_RECIPIENT_ALLOWLIST/, operationName);
  }
});
