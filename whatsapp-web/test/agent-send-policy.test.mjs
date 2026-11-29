// Unit tests for lib/agent-send-policy.mjs (copied from shared/optional into every plugin that uses it).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyAgentPolicy,
  assertToolOptIn,
  assertToolRecipientsAllowed,
  isRecipientAllowed,
  makeNodeOnly,
  parseAllowlist,
  requireToolOptIn,
  requireToolSend,
  wrapEach,
} from "../lib/agent-send-policy.mjs";

const OPT_IN_ENV = "DEMO_TOOL_ALLOW_SEND";
const ALLOWLIST_ENV = "DEMO_TOOL_RECIPIENT_ALLOWLIST";
const ID_RECIPIENTS = { allowlistEnv: ALLOWLIST_ENV, entryKind: "id", of: (args) => [String(args.to)] };
const demoOperation = { name: "send_demo", description: "Send a demo", run: async () => ({ data: "sent" }) };
const isPermissionDenied = (pattern) => (error) => error.kind === "permission_denied" && pattern.test(error.message);

function countingOperation() {
  const counter = { runs: 0 };
  return { counter, operation: { ...demoOperation, run: async () => ({ data: (counter.runs += 1) }) } };
}

test("assertToolOptIn refuses tool calls unless the env is exactly 1, and never limits nodes", () => {
  for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
    assert.throws(
      () => assertToolOptIn({ source: "tool", environment: { [OPT_IN_ENV]: value } }, "send_demo", OPT_IN_ENV),
      (error) => error.kind === "permission_denied" && error.message.includes(`${OPT_IN_ENV}=1`) && error.message.includes("send_demo"),
      String(value),
    );
  }
  assert.doesNotThrow(() => assertToolOptIn({ source: "tool", environment: { [OPT_IN_ENV]: "1" } }, "send_demo", OPT_IN_ENV));
  assert.doesNotThrow(() => assertToolOptIn({ source: "node", environment: {} }, "send_demo", OPT_IN_ENV));
});

test("requireToolOptIn refuses before the operation runs and names the env in the description", async () => {
  const { counter, operation } = countingOperation();
  const guarded = requireToolOptIn(OPT_IN_ENV)(operation);
  assert.equal(guarded.description, "Send a demo (as an agent tool only when DEMO_TOOL_ALLOW_SEND=1)");
  await assert.rejects(guarded.run({ source: "tool", environment: {}, args: {} }), isPermissionDenied(/DEMO_TOOL_ALLOW_SEND=1/));
  assert.equal(counter.runs, 0);
  await guarded.run({ source: "tool", environment: { [OPT_IN_ENV]: "1" }, args: {} });
  await guarded.run({ source: "node", environment: {}, args: {} });
  assert.equal(counter.runs, 2);
});

test("requireToolSend needs the opt-in first, then every recipient in the allowlist", async () => {
  const { counter, operation } = countingOperation();
  const guarded = requireToolSend({ optInEnv: OPT_IN_ENV, recipients: ID_RECIPIENTS })(operation);
  assert.equal(guarded.description, `Send a demo (as an agent tool only when ${OPT_IN_ENV}=1 and every recipient is in ${ALLOWLIST_ENV})`);
  const tool = (environment, to = "42") => guarded.run({ source: "tool", environment, args: { to } });
  await assert.rejects(tool({ [ALLOWLIST_ENV]: "42" }), isPermissionDenied(/DEMO_TOOL_ALLOW_SEND=1/));
  await assert.rejects(tool({ [OPT_IN_ENV]: "1" }), isPermissionDenied(/DEMO_TOOL_RECIPIENT_ALLOWLIST, which is not set/));
  await assert.rejects(tool({ [OPT_IN_ENV]: "1", [ALLOWLIST_ENV]: " , " }), isPermissionDenied(/not set/));
  await assert.rejects(tool({ [OPT_IN_ENV]: "1", [ALLOWLIST_ENV]: "41, 420" }), isPermissionDenied(/not allowed: 42$/));
  assert.equal(counter.runs, 0);
  await tool({ [OPT_IN_ENV]: "1", [ALLOWLIST_ENV]: "41, 42" });
  await guarded.run({ source: "node", environment: {}, args: { to: "anyone" } });
  assert.equal(counter.runs, 2);
});

test("requireToolSend refuses a tool call whose recipients cannot be told, and lets the target check refuse", async () => {
  const noRecipients = requireToolSend({ optInEnv: OPT_IN_ENV, recipients: { ...ID_RECIPIENTS, of: () => [] } })(demoOperation);
  const environment = { [OPT_IN_ENV]: "1", [ALLOWLIST_ENV]: "42" };
  await assert.rejects(noRecipients.run({ source: "tool", environment, args: {} }), isPermissionDenied(/names none that can be checked/));
  const refusingTarget = requireToolSend({
    optInEnv: OPT_IN_ENV,
    recipients: { ...ID_RECIPIENTS, of: () => assertToolOptIn({ source: "tool", environment: {} }, "by_name", "NEVER_SET") },
  })(demoOperation);
  await assert.rejects(refusingTarget.run({ source: "tool", environment, args: {} }), isPermissionDenied(/by_name/));
  assert.deepEqual(await noRecipients.run({ source: "node", environment: {}, args: {} }), { data: "sent" });
});

test("requireToolSend without recipients is a plain opt-in; a bad recipients policy is a plugin bug", async () => {
  const guarded = requireToolSend({ optInEnv: OPT_IN_ENV })(demoOperation);
  await assert.rejects(guarded.run({ source: "tool", environment: {}, args: {} }), isPermissionDenied(/DEMO_TOOL_ALLOW_SEND=1/));
  assert.deepEqual(await guarded.run({ source: "tool", environment: { [OPT_IN_ENV]: "1" }, args: {} }), { data: "sent" });
  assert.throws(() => requireToolSend({ optInEnv: OPT_IN_ENV, recipients: { ...ID_RECIPIENTS, entryKind: "email" } }), /entryKind/);
  assert.throws(() => requireToolSend({ optInEnv: OPT_IN_ENV, recipients: { ...ID_RECIPIENTS, of: undefined } }), /of\(args\)/);
});

test("parseAllowlist: exact numbers and explicit prefixes (trailing *) are normalised; ids are kept", () => {
  assert.deepEqual(parseAllowlist(" +62 812 3456 7890 , +6285 7*,, ", "X", "phone"), ["+6281234567890", "+62857*"]);
  assert.deepEqual(parseAllowlist(undefined, "X", "phone"), []);
  assert.deepEqual(parseAllowlist("-1001234567890, @my_channel, 123", "X", "id"), ["-1001234567890", "@my_channel", "123"]);
  for (const badId of ["U 1", "U1*", "x".repeat(101)]) assert.throws(() => parseAllowlist(badId, "X", "id"), (error) => error.kind === "invalid_input", badId);
});

test("parseAllowlist refuses malformed phone entries and country-wide prefixes", () => {
  for (const badEntry of ["62812", "+", "*", "+62x", "+62812", "+6281234567890**", "+62*812", "+62*", "+1*"]) {
    assert.throws(() => parseAllowlist(badEntry, "X_LIST", "phone"), (error) => error.kind === "invalid_input" && /X_LIST/.test(error.message), badEntry);
  }
});

test("isRecipientAllowed matches phone prefixes by prefix and everything else exactly", () => {
  assert.equal(isRecipientAllowed("+6281234567890", ["+62812*"], "phone"), true);
  assert.equal(isRecipientAllowed("+6285634567890", ["+62812*"], "phone"), false);
  assert.equal(isRecipientAllowed("+6281234567890", ["+6281234567890"], "phone"), true);
  assert.equal(isRecipientAllowed("123", ["1234"], "id"), false);
  assert.equal(isRecipientAllowed("1234", ["123"], "id"), false);
});

test("assertToolRecipientsAllowed lists each refused recipient once and never limits nodes", () => {
  const environment = { [ALLOWLIST_ENV]: "1" };
  assert.throws(() => assertToolRecipientsAllowed({ source: "tool", environment }, ["2", "2", "3", "1"], ID_RECIPIENTS), isPermissionDenied(/not allowed: 2, 3$/));
  assert.doesNotThrow(() => assertToolRecipientsAllowed({ source: "node", environment: {} }, ["2"], ID_RECIPIENTS));
});

test("applyAgentPolicy wraps only the named operations and refuses unknown names", () => {
  const operations = [demoOperation, { ...demoOperation, name: "read_demo" }];
  const wrapped = applyAgentPolicy(operations, { send_demo: makeNodeOnly });
  assert.equal(wrapped[0].nodeOnly, true);
  assert.equal(wrapped[1].nodeOnly, undefined);
  assert.throws(() => applyAgentPolicy(operations, { send_dmeo: makeNodeOnly }), /send_dmeo/);
  assert.deepEqual(Object.keys(wrapEach(["a", "b"], makeNodeOnly)), ["a", "b"]);
});
