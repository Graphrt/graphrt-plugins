/**
 * Runs the plugin's Python tests (test/test_lint.py). They need sqlglot (requirements.txt) and skip without
 * it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDirectory = join(dirname(fileURLToPath(import.meta.url)), "..");
const python = process.platform === "win32" ? "python" : "python3";

test("python tests", { skip: spawnSync(python, ["--version"]).status !== 0 && "python3 is not installed" }, () => {
  const run = spawnSync(python, ["-m", "unittest", "discover", "-s", "test", "-p", "test_*.py"], { cwd: pluginDirectory, encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});

const sqlglotAvailable = spawnSync(python, ["-c", "import sqlglot"]).status === 0;
const skipWithoutSqlglot = !sqlglotAvailable && "sqlglot is not installed";

/** Sends one node.run request to a fresh plugin process and returns its reply (object). */
function runNode(kind, config) {
  const messages = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocol_version: 1 } },
    { jsonrpc: "2.0", id: 2, method: "node.run", params: { kind, node_id: "n", run_id: "r", config } },
  ];
  const run = spawnSync(python, ["-u", "plugin.py"], {
    cwd: pluginDirectory,
    encoding: "utf8",
    input: messages.map((message) => JSON.stringify(message)).join("\n") + "\n",
    timeout: 60000,
  });
  const replies = run.stdout.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
  const reply = replies.find((candidate) => candidate.id === 2);
  assert.ok(reply, `no reply for ${kind}: ${run.stdout}\n${run.stderr}`);
  return reply;
}

test("sql-lint.check passes a documented read-only query", { skip: skipWithoutSqlglot }, () => {
  const reply = runNode("sql-lint.check", {
    sql: "SELECT id FROM `acme-prod.sales.orders`",
    known_tables: ["sales.orders"],
    require_qualified: true,
  });
  assert.ok(reply.result, JSON.stringify(reply));
  assert.equal(reply.result.outputs.passed, true, reply.result.outputs.notes);
});

test("sql-lint.check fails an undocumented table when on_fail is error", { skip: skipWithoutSqlglot }, () => {
  const reply = runNode("sql-lint.check", { sql: "SELECT * FROM nowhere", known_tables: ["crm.customers"], on_fail: "error" });
  assert.ok(reply.error, JSON.stringify(reply));
  assert.equal(reply.error.data.kind, "sql_check");
});

test("sql-lint.check refuses a write statement", { skip: skipWithoutSqlglot }, () => {
  const reply = runNode("sql-lint.check", { sql: "DELETE FROM `acme-prod.sales.orders` WHERE id = 1" });
  assert.ok(reply.result, JSON.stringify(reply));
  assert.equal(reply.result.outputs.passed, false);
});

test("sql-lint.check rejects a missing sql option as invalid_config", { skip: skipWithoutSqlglot }, () => {
  const reply = runNode("sql-lint.check", {});
  assert.ok(reply.error, JSON.stringify(reply));
  assert.equal(reply.error.data.kind, "invalid_config");
});

test("sql-lint.compare scores two identical queries as 1", { skip: skipWithoutSqlglot }, () => {
  const sql = "SELECT COUNT(*) AS n FROM `acme-prod.sales.orders` WHERE paid = 1";
  const reply = runNode("sql-lint.compare", { sql, reference: sql });
  assert.ok(reply.result, JSON.stringify(reply));
  assert.equal(reply.result.outputs.score, 1);
});

test("sql-lint.compare scores a query that drops a filter below 1", { skip: skipWithoutSqlglot }, () => {
  const reply = runNode("sql-lint.compare", {
    sql: "SELECT COUNT(*) AS n FROM `acme-prod.sales.orders`",
    reference: "SELECT COUNT(*) AS n FROM `acme-prod.sales.orders` WHERE paid = 1",
  });
  assert.ok(reply.result, JSON.stringify(reply));
  assert.ok(reply.result.outputs.score < 1);
});

test("sql-lint.compare requires a reference query", { skip: skipWithoutSqlglot }, () => {
  const reply = runNode("sql-lint.compare", { sql: "SELECT 1" });
  assert.ok(reply.error, JSON.stringify(reply));
  assert.equal(reply.error.data.kind, "invalid_config");
});
