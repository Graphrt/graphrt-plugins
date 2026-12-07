import { test } from "node:test";
import assert from "node:assert/strict";
import { withRunner } from "./helpers.mjs";
import { createPluginDefinition } from "../definition.mjs";

test("execute fails closed when the call has no source (neither node nor tool)", () =>
  withRunner({}, async ({ runOperation, log }) => {
    await assert.rejects(runOperation("execute", { sql: "DELETE FROM items" }), { kind: "permission_denied" });
    await assert.rejects(runOperation("execute", { sql: "DELETE FROM items" }, { source: "something-else" }), { kind: "permission_denied" });
    assert.equal(log.pools.length, 0);
  }));

test("POSTGRES_STATEMENT_TIMEOUT_MS is a ceiling for tool calls but not for nodes", () =>
  withRunner({ environment: { POSTGRES_STATEMENT_TIMEOUT_MS: "2000" } }, async ({ runOperation, log }) => {
    await runOperation("query", { sql: "SELECT 1", statement_timeout_ms: 600000 }, { source: "tool" });
    await runOperation("query", { sql: "SELECT 1", statement_timeout_ms: 1500 }, { source: "tool" });
    await runOperation("query", { sql: "SELECT 1", statement_timeout_ms: 600000 }, { source: "node" });
    const timeouts = log.queries.filter((entry) => entry.text.includes("'statement_timeout'")).map((entry) => entry.values[0]);
    assert.deepEqual(timeouts, ["2000", "1500", "600000"]);
  }));

test("tool effects: only execute is a write, and it names its opt-in env", () => {
  const definition = createPluginDefinition();
  const effectsByName = new Map(definition.operations.map((operation) => [operation.name, operation.effects]));
  assert.deepEqual(effectsByName.get("execute"), ["write"]);
  for (const readName of ["query", "explain", "list_tables", "describe_table"]) assert.deepEqual(effectsByName.get(readName), ["read"]);
  assert.equal(definition.operations.find((operation) => operation.name === "execute").toolOptInEnv, "POSTGRES_TOOL_ALLOW_WRITES");
});
