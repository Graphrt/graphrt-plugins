// Agent tool gates: send_message and send_file need WHATSAPP_WEB_TOOL_ALLOW_SEND=1 and a `phone` in
// WHATSAPP_WEB_TOOL_RECIPIENT_ALLOWLIST; tools cannot send by chat_name. Workflow nodes are never limited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";
import { createTestRunner } from "./helpers.mjs";

const OPT_IN = { WHATSAPP_WEB_TOOL_ALLOW_SEND: "1" };
const ALLOWED = { ...OPT_IN, WHATSAPP_WEB_TOOL_RECIPIENT_ALLOWLIST: "+62 812 3456 789, +6285*" };

async function withFileRunner(environment, testBody) {
  const fileDirectory = await mkdtemp(join(tmpdir(), "whatsapp-web-policy-"));
  const filePath = join(fileDirectory, "nota.pdf");
  await writeFile(filePath, "%PDF-1.4\n");
  const runner = await createTestRunner({ environment: { WHATSAPP_WEB_ALLOWED_FILE_DIRS: fileDirectory, ...environment } });
  try {
    await testBody({ ...runner, filePath });
  } finally {
    await runner.cleanup();
    await rm(fileDirectory, { recursive: true, force: true });
  }
}

const sendCases = (filePath) => [
  ["send_message", { phone: "+628123456789", text: "halo" }],
  ["send_file", { phone: "+628123456789", file: filePath }],
];

test("tool sends are refused without WHATSAPP_WEB_TOOL_ALLOW_SEND=1, before the browser does anything", () =>
  withFileRunner({ WHATSAPP_WEB_TOOL_RECIPIENT_ALLOWLIST: "+628123456789" }, async ({ runOperation, driver, filePath }) => {
    for (const [operationName, args] of sendCases(filePath)) {
      await assert.rejects(runOperation(operationName, args), (error) => error.kind === "permission_denied" && /WHATSAPP_WEB_TOOL_ALLOW_SEND=1/.test(error.message), operationName);
    }
    assert.equal(driver.calls.length, 0);
  }));

test("tool sends are refused while the allowlist is unset or misses the number", async () => {
  for (const environment of [OPT_IN, { ...OPT_IN, WHATSAPP_WEB_TOOL_RECIPIENT_ALLOWLIST: "+628129999999" }]) {
    await withFileRunner(environment, async ({ runOperation, driver, filePath }) => {
      for (const [operationName, args] of sendCases(filePath)) {
        await assert.rejects(runOperation(operationName, args), (error) => error.kind === "permission_denied" && /WHATSAPP_WEB_TOOL_RECIPIENT_ALLOWLIST/.test(error.message), operationName);
      }
      assert.equal(driver.calls.length, 0);
    });
  }
});

test("tool sends run with the opt-in and the number in the allowlist (exact or prefix)", () =>
  withFileRunner(ALLOWED, async ({ runOperation, driver, filePath }) => {
    for (const [operationName, args] of sendCases(filePath)) await runOperation(operationName, args);
    await runOperation("send_message", { phone: "0062 857 1111 2222", text: "halo" });
    assert.deepEqual(driver.calls.map(([method]) => method), ["sendText", "sendFile", "sendText"]);
  }));

test("tools cannot send by chat_name, even with the opt-in; nodes can, without any env", () =>
  withFileRunner(ALLOWED, async ({ runOperation, driver, filePath }) => {
    await assert.rejects(runOperation("send_message", { chat_name: "Ibu", text: "halo" }), (error) => error.kind === "permission_denied" && /chat_name/.test(error.message));
    await assert.rejects(runOperation("send_file", { chat_name: "Ibu", file: filePath }), { kind: "permission_denied" });
    assert.equal(driver.calls.length, 0);
    await runOperation("send_message", { chat_name: "Ibu", text: "halo" }, "node");
    assert.equal(driver.calls.length, 1);
  }));

test("a malformed phone is still invalid_input for a tool, and the tool descriptions name both envs", () =>
  withFileRunner(ALLOWED, async ({ runOperation }) => {
    await assert.rejects(runOperation("send_message", { phone: "08123456789", text: "hi" }), { kind: "invalid_input" });
    const tools = new Map(buildManifest(pluginDefinition).tools.map((tool) => [tool.name, tool]));
    for (const toolName of ["send_message", "send_file"]) {
      assert.match(tools.get(toolName).description, /WHATSAPP_WEB_TOOL_ALLOW_SEND=1 and every recipient is in WHATSAPP_WEB_TOOL_RECIPIENT_ALLOWLIST/);
    }
  }));
