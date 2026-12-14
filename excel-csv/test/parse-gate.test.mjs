/**
 * The gate that lets one table parse run at a time by default (lib/parse-gate.mjs).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createParseGate } from "../lib/parse-gate.mjs";
import { readTableSettings } from "../lib/client.mjs";

function deferred() {
  let release;
  const promise = new Promise((resolvePromise) => { release = resolvePromise; });
  return { promise, release };
}

test("tasks beyond the limit wait and then run in the order they came", async () => {
  const gate = createParseGate();
  const started = [];
  const holds = [deferred(), deferred(), deferred()];
  const runs = holds.map((hold, index) => gate.run(1, async () => { started.push(index); await hold.promise; return index; }));
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.deepEqual(started, [0]);
  holds[0].release();
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.deepEqual(started, [0, 1]);
  holds[1].release();
  holds[2].release();
  assert.deepEqual(await Promise.all(runs), [0, 1, 2]);
  assert.deepEqual(started, [0, 1, 2]);
});

test("a higher limit lets that many run together", async () => {
  const gate = createParseGate();
  let active = 0;
  let peak = 0;
  const work = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    active -= 1;
  };
  await Promise.all(Array.from({ length: 6 }, () => gate.run(2, work)));
  assert.equal(peak, 2);
});

test("a failing task frees its place and its error reaches only its caller", async () => {
  const gate = createParseGate();
  const failing = gate.run(1, async () => { throw new Error("boom"); });
  const next = gate.run(1, async () => "ok");
  await assert.rejects(failing, /boom/);
  assert.equal(await next, "ok");
});

test("a call cancelled while it waits never starts and does not block the others", async () => {
  const gate = createParseGate();
  const hold = deferred();
  const first = gate.run(1, () => hold.promise);
  const controller = new AbortController();
  let didStart = false;
  const waiting = gate.run(1, async () => { didStart = true; }, { signal: controller.signal });
  const last = gate.run(1, async () => "last");
  controller.abort();
  await assert.rejects(waiting, (error) => error.kind === "cancelled");
  hold.release();
  await first;
  assert.equal(await last, "last");
  assert.equal(didStart, false);
});

test("a call already cancelled is refused at once", async () => {
  const gate = createParseGate();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(gate.run(1, async () => "never", { signal: controller.signal }), (error) => error.kind === "cancelled");
});

test("one parse at a time is the default, and EXCEL_CSV_MAX_PARALLEL_PARSES changes it", () => {
  assert.equal(readTableSettings({}).maxParallelParses, 1);
  assert.equal(readTableSettings({ EXCEL_CSV_MAX_PARALLEL_PARSES: "3" }).maxParallelParses, 3);
  assert.throws(() => readTableSettings({ EXCEL_CSV_MAX_PARALLEL_PARSES: "0" }), /EXCEL_CSV_MAX_PARALLEL_PARSES/);
});
