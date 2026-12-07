/**
 * Audit follow-ups: mget never reads values the result cap would drop, cut collection values are flagged,
 * blank zadd scores are refused, `command` names cannot use the "|" container syntax, and the connection
 * options keep ioredis 6.1 maintenance handoffs off.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConnectionOptions } from "../lib/connection-pool.mjs";
import { createTestRunner } from "./helpers.mjs";

const bulk = (...texts) => texts.map((text) => Buffer.from(String(text)));

test("mget reads only the keys whose values can fit the result cap", async () => {
  const { runOperation, state } = createTestRunner({
    environment: { REDIS_MAX_RESULT_BYTES: "2200", REDIS_MAX_VALUE_BYTES: "1000" },
    responders: { strlen: () => 1000, get: () => Buffer.from("x".repeat(1000)) },
  });
  const output = await runOperation("mget", { keys: ["a", "b", "c", "d"] });
  const valueReads = state.commands.filter((command) => command[0] === "get" || command[0] === "getrange");
  assert.deepEqual(valueReads.map((command) => command[1]), ["a", "b"], "c and d must never be loaded");
  assert.equal(output.data.truncated, true);
  assert.deepEqual(output.data.omitted_keys, ["c", "d"]);
  assert.equal(output.data.values.length, 2);
});

test("mget without a cap problem reads every key and is not truncated", async () => {
  const { runOperation, state } = createTestRunner({ responders: { strlen: () => 3, get: () => Buffer.from("abc") } });
  const output = await runOperation("mget", { keys: ["a", "b"] });
  assert.equal(state.commands.filter((command) => command[0] === "get").length, 2);
  assert.equal(output.data.truncated, false);
  assert.equal(output.data.omitted_keys, undefined);
});

test("a list item above REDIS_MAX_VALUE_BYTES is cut and the result says values_truncated", async () => {
  const { runOperation } = createTestRunner({
    environment: { REDIS_MAX_VALUE_BYTES: "4" },
    responders: { llen: () => 2, lrange: () => bulk("abcdefgh", "ok") },
  });
  const output = await runOperation("lrange", { key: "l" });
  assert.deepEqual(output.data.values, ["abcd", "ok"]);
  assert.equal(output.data.values_truncated, true);
  assert.equal(output.data.truncated, false);
});

test("set members, sorted-set members and hash values are flagged when cut, and not flagged when whole", async () => {
  const { runOperation } = createTestRunner({
    environment: { REDIS_MAX_VALUE_BYTES: "4" },
    responders: {
      scard: () => 1,
      smembers: () => bulk("abcdefgh"),
      zcard: () => 1,
      zrange: () => bulk("abcdefgh"),
      hlen: () => 1,
      hscan: () => [Buffer.from("0"), bulk("field", "abcdefgh")],
    },
  });
  assert.equal((await runOperation("smembers", { key: "s" })).data.values_truncated, true);
  assert.equal((await runOperation("zrange", { key: "z" })).data.values_truncated, true);
  const hash = await runOperation("hgetall", { key: "h" });
  assert.equal(hash.data.values_truncated, true);
  assert.deepEqual(hash.data.fields, { field: "abcd" });

  const whole = createTestRunner({ responders: { scard: () => 1, smembers: () => bulk("abc") } });
  assert.equal((await whole.runOperation("smembers", { key: "s" })).data.values_truncated, undefined);
});

test("zadd refuses a blank or non-numeric score instead of storing 0", async () => {
  const { runOperation, state } = createTestRunner();
  for (const score of ["", "   ", "abc", null]) {
    await assert.rejects(
      runOperation("zadd", { key: "z", members: [{ member: "a", score }] }),
      (error) => error.kind === "invalid_input" && /score/.test(error.message),
      `score ${JSON.stringify(score)}`,
    );
  }
  assert.ok(!state.commands.some((command) => command[0] === "zadd"));
});

test("zadd still accepts numeric strings, numbers and infinities", async () => {
  const { runOperation, state } = createTestRunner();
  await runOperation("zadd", { key: "z", members: [{ member: "a", score: "1.5" }, { member: "b", score: 2 }, { member: "c", score: "-inf" }] });
  assert.deepEqual(state.commands.find((command) => command[0] === "zadd"), ["zadd", "z", "1.5", "a", "2", "b", "-inf", "c"]);
});

test("command refuses a container command written with the | syntax", async () => {
  const { runOperation, state } = createTestRunner();
  await assert.rejects(runOperation("command", { command: "config|get", args: ["maxmemory"] }), (error) => error.kind === "invalid_input");
  assert.equal(state.commands.length, 0);
});

test("the connection options keep ioredis maintenance handoffs, retries and queuing off", () => {
  const options = buildConnectionOptions(5000);
  assert.equal(options.maintNotifications, "disabled");
  assert.equal(options.enableOfflineQueue, false);
  assert.equal(options.retryStrategy(), null);
});
