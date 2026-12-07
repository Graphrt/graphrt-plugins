import { test } from "node:test";
import assert from "node:assert/strict";
import { assertRecipientsAllowed } from "../lib/recipient-policy.mjs";

// This test file is identical in brevo, sendgrid and resend (like lib/recipient-policy.mjs).
const ALLOWLIST_ENV = "TEST_TOOL_RECIPIENT_ALLOWLIST";
const toolContext = (allowlist) => ({ source: "tool", environment: allowlist === undefined ? {} : { [ALLOWLIST_ENV]: allowlist } });

test("tool sends refuse non-ASCII addresses, so U+212A (Kelvin sign) cannot case-fold onto an allowed k", () => {
  const kelvinAddress = "Kate@example.com";
  assert.equal(kelvinAddress.toLowerCase(), "kate@example.com");
  assert.throws(() => assertRecipientsAllowed(toolContext("kate@example.com"), [kelvinAddress], ALLOWLIST_ENV), (error) => error.kind === "permission_denied" && /ASCII/.test(error.message));
  assert.throws(() => assertRecipientsAllowed(toolContext(), ["josé@example.com"], ALLOWLIST_ENV), (error) => error.kind === "permission_denied");
});

test("ASCII tool recipients are matched case-insensitively; nodes are not limited", () => {
  assertRecipientsAllowed(toolContext("kate@example.com,@example.org"), ["Kate@Example.com", "ops@example.org"], ALLOWLIST_ENV);
  assert.throws(() => assertRecipientsAllowed(toolContext("@example.org"), ["kate@example.com"], ALLOWLIST_ENV), (error) => error.kind === "permission_denied");
  assertRecipientsAllowed({ source: "node", environment: { [ALLOWLIST_ENV]: "@example.org" } }, ["Kate@example.com"], ALLOWLIST_ENV);
});

test("with no allowlist a tool send is refused unless the allow-any setting is 1, and the message says what to ask for", () => {
  const ALLOW_ANY_ENV = "TEST_TOOL_ALLOW_ANY_RECIPIENT";
  assert.throws(
    () => assertRecipientsAllowed(toolContext(), ["kate@example.com"], ALLOWLIST_ENV, ALLOW_ANY_ENV),
    (error) => error.kind === "permission_denied" && error.message.includes(ALLOWLIST_ENV) && error.message.includes(`${ALLOW_ANY_ENV}=1`),
  );
  assert.throws(() => assertRecipientsAllowed({ source: "tool", environment: { [ALLOW_ANY_ENV]: "true" } }, ["kate@example.com"], ALLOWLIST_ENV, ALLOW_ANY_ENV), (error) => error.kind === "permission_denied");
  assertRecipientsAllowed({ source: "tool", environment: { [ALLOW_ANY_ENV]: "1" } }, ["kate@example.com"], ALLOWLIST_ENV, ALLOW_ANY_ENV);
  // The allowlist wins over allow-any, and look-alike addresses stay refused.
  assert.throws(() => assertRecipientsAllowed({ source: "tool", environment: { [ALLOWLIST_ENV]: "@example.org", [ALLOW_ANY_ENV]: "1" } }, ["kate@example.com"], ALLOWLIST_ENV, ALLOW_ANY_ENV), (error) => error.kind === "permission_denied");
  assert.throws(() => assertRecipientsAllowed({ source: "tool", environment: { [ALLOW_ANY_ENV]: "1" } }, ["josé@example.com"], ALLOWLIST_ENV, ALLOW_ANY_ENV), (error) => /ASCII/.test(error.message));
});
