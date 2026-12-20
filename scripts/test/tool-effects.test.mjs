import { test } from "node:test";
import assert from "node:assert/strict";
import { findToolEffectProblems } from "../lib/tool-effects.mjs";

const tool = (name, fields = {}) => ({ name, description: name, parameters: { type: "object" }, run: async () => ({ data: null }), ...fields });

test("a tool behind a send gate needs effects send", () => {
  const problems = findToolEffectProblems({
    name: "demo",
    operations: [
      tool("send_message", { toolOptInEnv: "DEMO_TOOL_ALLOW_SEND", effects: ["write"] }),
      tool("post", { toolOptInEnv: "DEMO_TOOL_ALLOW_POST", effects: ["read"] }),
      tool("dm", { toolRecipientAllowlistEnv: "DEMO_TOOL_RECIPIENT_ALLOWLIST", effects: ["write"] }),
      tool("publish", { toolOptInEnv: "DEMO_TOOL_ALLOW_PUBLISH", effects: ["send"] }),
    ],
  });
  assert.equal(problems.length, 3);
  assert.match(problems[0], /demo: tool `send_message` is behind the send gate DEMO_TOOL_ALLOW_SEND/);
  assert.match(problems[1], /`post` is behind the send gate DEMO_TOOL_ALLOW_POST/);
  assert.match(problems[2], /`dm` is behind the send gate DEMO_TOOL_RECIPIENT_ALLOWLIST/);
});

test("a tool behind a payment gate needs effects pay; other gates need nothing in particular", () => {
  const problems = findToolEffectProblems({
    name: "demo",
    operations: [
      tool("charge", { toolOptInEnv: "DEMO_TOOL_ALLOW_PAYMENTS", effects: ["write"] }),
      tool("invoice", { toolOptInEnv: "DEMO_TOOL_ALLOW_INVOICES", effects: ["pay"] }),
      tool("update", { toolOptInEnv: "DEMO_TOOL_ALLOW_WRITES", effects: ["write"] }),
    ],
  });
  assert.deepEqual(problems.length, 1);
  assert.match(problems[0], /`charge` is behind the payment gate DEMO_TOOL_ALLOW_PAYMENTS/);
});

test("a gated tool without any effects is reported, a node-only one is not", () => {
  const problems = findToolEffectProblems({
    name: "demo",
    operations: [tool("send_message", { toolOptInEnv: "DEMO_TOOL_ALLOW_SEND" }), tool("delete", { toolOptInEnv: "DEMO_TOOL_ALLOW_SEND", nodeOnly: true })],
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /`send_message`/);
});

test("a plugin that declares effects declares them on every tool", () => {
  const problems = findToolEffectProblems({ name: "demo", operations: [tool("get", { effects: ["read"] }), tool("update")] });
  assert.deepEqual(problems.length, 1);
  assert.match(problems[0], /these do not: update/);
  assert.deepEqual(findToolEffectProblems({ name: "demo", operations: [tool("get"), tool("update")] }), []);
});

test("invalid effects are reported instead of thrown", () => {
  const problems = findToolEffectProblems({ name: "demo", operations: [tool("get", { effects: ["read", "read"] })] });
  assert.match(problems[0], /effects must be distinct values/);
});

test("a tool named like a change declares write, send or pay, not only read", () => {
  const plugin = (effects) => ({ name: "crm", operations: [{ name: "update_contact", effects }, { name: "getOrders", effects: ["read"] }] });
  const [problem] = findToolEffectProblems(plugin(["read"]));
  assert.match(problem, /crm: tool `update_contact` changes data by its name/);
  assert.deepEqual(findToolEffectProblems(plugin(["write"])), []);
  assert.deepEqual(findToolEffectProblems(plugin(["read", "send"])), []);
  const camel = { name: "crm", operations: [{ name: "deleteRow", effects: ["read"] }] };
  assert.equal(findToolEffectProblems(camel).length, 1);
  // An export of existing records named "create_..." is listed as reading.
  const tiktok = { name: "tiktok-ads", operations: [{ name: "create_lead_download_task", effects: ["read"] }] };
  assert.deepEqual(findToolEffectProblems(tiktok), []);
});

test("a tool that asks a model for an answer may be named create_ and declare only read", () => {
  for (const name of ["create_chat_completion", "create_embeddings", "create_moderation", "create_speech", "create_transcription", "create_response", "create_fim_completion", "create_prediction"]) {
    assert.deepEqual(findToolEffectProblems({ name: "openai", operations: [{ name, effects: ["read"] }] }), [], name);
  }
  // A batch job or an upload still changes what the service keeps.
  for (const name of ["create_batch", "create_batch_job", "create_chat_completion_job"]) {
    assert.equal(findToolEffectProblems({ name: "openai", operations: [{ name, effects: ["read"] }] }).length, 1, name);
  }
});
