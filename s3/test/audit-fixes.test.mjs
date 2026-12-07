/**
 * Audit follow-ups: byte ranges are validated before any request, and an unversioned DELETE is not retried after
 * an unknown outcome (it could add a second delete marker).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runS3, runS3Failing, xmlError } from "./helpers.mjs";

for (const range of ["bytes=-", "bytes=", "bytes=a-b", "0-10", "bytes=1-2,4-5", "bytes=1 -2"]) {
  test(`get_object refuses the range ${JSON.stringify(range)} before any request`, async () => {
    for (const output of ["file", "text"]) {
      const { error, calls } = await runS3Failing("get_object", { bucket: "b-1", key: "k", output, range });
      assert.equal(error.kind, "invalid_input");
      assert.match(error.message, /bytes=0-1023/);
      assert.equal(calls.length, 0);
    }
  });
}

for (const range of ["bytes=0-1023", "bytes=100-", "bytes=-500"]) {
  test(`get_object text sends the range ${range}`, async () => {
    const { calls } = await runS3("get_object", { bucket: "b-1", key: "k", output: "text", range }, { responses: [{ status: 206, body: "ab" }] });
    assert.equal(calls[0].headers.range, range);
  });
}

test("delete_object without a version id is not retried after a 5xx, and says the outcome is unknown", async () => {
  const { error, calls } = await runS3Failing("delete_object", { bucket: "b-1", key: "a.txt" }, { responses: [xmlError(500, "InternalError"), { status: 204 }] });
  assert.equal(calls.length, 1);
  assert.equal(error.retryable, false);
  assert.match(error.message, /outcome unknown/);
});

test("delete_object without a version id is not retried after a network failure", async () => {
  const { error, calls } = await runS3Failing("delete_object", { bucket: "b-1", key: "a.txt" }, { responses: [{ throws: Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } }) }, { status: 204 }] });
  assert.equal(calls.length, 1);
  assert.equal(error.kind, "network_error");
  assert.equal(error.retryable, false);
});

test("delete_object of one version is repeatable and is retried after a 5xx", async () => {
  const { output, calls } = await runS3("delete_object", { bucket: "b-1", key: "a.txt", version_id: "v1" }, { responses: [xmlError(500, "InternalError"), { status: 204, headers: { "x-amz-version-id": "v1" } }] });
  assert.equal(calls.length, 2);
  assert.equal(output.data.deleted, true);
  assert.equal(output.data.version_id, "v1");
});
