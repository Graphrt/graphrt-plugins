import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

const environment = { WOOCOMMERCE_SITE_URL: "https://shop.example.com", WOOCOMMERCE_CONSUMER_KEY: "ck_fake", WOOCOMMERCE_CONSUMER_SECRET: "cs_fake" };

async function run(operationName, args, { source = "node", extraEnvironment = {}, responses = [{ body: [] }] } = {}) {
  const recordingFetch = createRecordingFetch(responses);
  const runner = createOperationRunner(pluginDefinition, { ...environment, ...extraEnvironment }, { fetchImpl: recordingFetch });
  return { result: await runner(operationName, args, { source }), calls: recordingFetch.calls };
}

test("list_orders and list_products cap the page size at 100 and send per_page", async () => {
  await assert.rejects(run("list_orders", { limit: 101 }), (error) => error.kind === "invalid_input");
  await assert.rejects(run("list_products", { limit: 0 }), (error) => error.kind === "invalid_input");
  const { calls } = await run("list_orders", { limit: 100 });
  assert.equal(new URL(calls[0].url).searchParams.get("per_page"), "100");
});

test("ids must be positive integers and an order status must be a known one", async () => {
  await assert.rejects(run("get_order", { order_id: 0 }), (error) => error.kind === "invalid_input");
  await assert.rejects(run("get_product", { product_id: "../payment_gateways" }), (error) => error.kind === "invalid_input");
  await assert.rejects(run("get_customer", { customer_id: -1 }), (error) => error.kind === "invalid_input");
  await assert.rejects(run("update_order_status", { order_id: 1, status: "shipped" }), (error) => error.kind === "invalid_input");
  await assert.rejects(run("create_refund", { order_id: 1 }), (error) => error.kind === "invalid_input");
});

test("workflow nodes may set prices, stock and any order status; no key leaks into the URL", async () => {
  const product = await run("update_product", { product_id: 5, regular_price: "19.99", stock_quantity: 3 });
  assert.deepEqual(product.calls[0].json ?? JSON.parse(product.calls[0].body), { regular_price: "19.99", stock_quantity: 3 });
  const order = await run("update_order_status", { order_id: 9, status: "completed" });
  assert.equal(order.calls[0].method, "PUT");
  assert.equal(order.calls[0].url.includes("ck_fake"), false);
});

test("a rate limit answer is an error with the WooCommerce message, not an empty result", async () => {
  const limited = [{ status: 429, body: { code: "too_many_requests", message: "Too many requests." }, headers: { "retry-after": "0" } }];
  await assert.rejects(run("list_orders", {}, { responses: [...limited, ...limited, ...limited] }), (error) => error.message.includes("Too many requests"));
});
