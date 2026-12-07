import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

async function createSnap(args) {
  const recordingFetch = createRecordingFetch([{ status: 201, body: { token: "tok", redirect_url: "https://app.sandbox.midtrans.com/snap/v3/redirection/tok" } }]);
  const runner = createOperationRunner(pluginDefinition, { MIDTRANS_SERVER_KEY: "SB-Mid-server-fake" }, { fetchImpl: recordingFetch });
  const result = await runner("create_snap_transaction", { order_id: "O-1", ...args }, { source: "node" });
  return { result, calls: recordingFetch.calls };
}

test("create_snap_transaction accepts items that add up, including a discount line", async () => {
  const { calls } = await createSnap({ gross_amount: 9000, item_details: [{ id: "a", name: "A", price: 5000, quantity: 2 }, { id: "d", name: "Diskon", price: -1000, quantity: 1 }] });
  assert.equal(calls.length, 1);
});

test("create_snap_transaction refuses a total that differs from the items, before any request", async () => {
  const recordingFetch = createRecordingFetch([]);
  const runner = createOperationRunner(pluginDefinition, { MIDTRANS_SERVER_KEY: "SB-Mid-server-fake" }, { fetchImpl: recordingFetch });
  await assert.rejects(
    runner("create_snap_transaction", { order_id: "O-1", gross_amount: 9999, item_details: [{ id: "a", name: "A", price: 5000, quantity: 2 }] }, { source: "node" }),
    (error) => error.kind === "invalid_input" && error.message.includes("10000"),
  );
  assert.equal(recordingFetch.calls.length, 0);
});

test("create_snap_transaction refuses fractional prices and zero quantities", async () => {
  await assert.rejects(createSnap({ gross_amount: 5000, item_details: [{ id: "a", name: "A", price: 2500.5, quantity: 2 }] }), (error) => error.kind === "invalid_input" && error.message.includes("price"));
  await assert.rejects(createSnap({ gross_amount: 0 + 5000, item_details: [{ id: "a", name: "A", price: 5000, quantity: 0 }] }), (error) => error.kind === "invalid_input" && error.message.includes("quantity"));
});

test("create_snap_transaction without item_details is sent as is", async () => {
  const { calls } = await createSnap({ gross_amount: 12345 });
  assert.equal(calls[0].json.transaction_details.gross_amount, 12345);
});
