import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";
import { TEST_ENVIRONMENT, isInvalidInput } from "./helpers.mjs";

const TIMES = { start: "2026-11-20T09:00:00Z", end: "2026-11-20T10:00:00Z" };

async function createWith(extraArgs) {
  const recordingFetch = createRecordingFetch([{ body: { id: "abcde12345", status: "confirmed" } }]);
  const runOperation = createOperationRunner(pluginDefinition, TEST_ENVIRONMENT, { fetchImpl: recordingFetch });
  const output = await runOperation("create_event", { ...TIMES, ...extraArgs }, { source: "node" });
  return { output, calls: recordingFetch.calls };
}

async function assertRejectedWithoutRequest(extraArgs, expectedMessage) {
  const recordingFetch = createRecordingFetch([]);
  const runOperation = createOperationRunner(pluginDefinition, TEST_ENVIRONMENT, { fetchImpl: recordingFetch });
  await assert.rejects(runOperation("create_event", { ...TIMES, ...extraArgs }, { source: "node" }), (error) => isInvalidInput(error) && expectedMessage.test(error.message));
  assert.equal(recordingFetch.calls.length, 0);
}

test("attendee `optional` given as the text \"false\" stays false", async () => {
  const { calls } = await createWith({ attendees: [{ email: "sari@example.com", optional: "false" }, { email: "budi@example.com", optional: "true" }] });
  const sentAttendees = calls[0].json.attendees;
  assert.equal(sentAttendees[0].optional, false);
  assert.equal(sentAttendees[1].optional, true);
});

test("attendee `optional` that is not a boolean is refused", async () => {
  await assertRejectedWithoutRequest({ attendees: [{ email: "sari@example.com", optional: "maybe" }] }, /attendees\[0\]\.optional/);
});

test("reminder minutes that are blank or null are refused, not turned into 0", async () => {
  await assertRejectedWithoutRequest({ reminders: [{ minutes: "" }] }, /reminders\[0\]\.minutes/);
  await assertRejectedWithoutRequest({ reminders: [{ minutes: null }] }, /reminders\[0\]\.minutes/);
  await assertRejectedWithoutRequest({ reminders: [{ method: "popup" }] }, /reminders\[0\]\.minutes/);
});

test("reminder minutes given as text digits are accepted", async () => {
  const { calls } = await createWith({ reminders: [{ minutes: "15" }] });
  assert.deepEqual(calls[0].json.reminders.overrides, [{ method: "popup", minutes: 15 }]);
});
