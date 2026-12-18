import { test } from "node:test";
import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { resolveSettings } from "../lib/settings.mjs";
import { withProject } from "./helpers.mjs";

test("every file format is read: tsv, json, ndjson, parquet, a custom delimiter and a CSV without header", async () => {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  const parquetPath = join(tmpdir(), `graphrt-duckdb-test-${process.pid}.parquet`);
  await connection.run(`COPY (SELECT 'Kemang' AS store, 7 AS n) TO '${parquetPath}' (FORMAT parquet)`);
  const { readFile, rm } = await import("node:fs/promises");
  const parquetBytes = await readFile(parquetPath);
  await rm(parquetPath, { force: true });
  connection.closeSync();
  instance.closeSync();
  await withProject({ files: {
    "data/a.tsv": "store\tn\nKemang\t3\n",
    "data/b.json": '[{"store": "Dago", "n": 4}]',
    "data/c.ndjson": '{"store": "A", "n": 1}\n{"store": "B", "n": 2}\n',
    "data/d.txt": "store;n\nSudirman;5\n",
    "data/e.csv": "Kemang,9\nDago,8\n",
  } }, async ({ query, projectDirectory }) => {
    await writeFile(join(projectDirectory, "data", "f.parquet"), parquetBytes);
    const data = await query({
      tables: {
        a: "data/a.tsv",
        b: "data/b.json",
        c: "data/c.ndjson",
        d: { path: "data/d.txt", delimiter: ";" },
        e: { path: "data/e.csv", header: false },
        f: "data/f.parquet",
      },
      sql: "SELECT (SELECT n FROM a) AS a, (SELECT n FROM b) AS b, (SELECT sum(n) FROM c) AS c, (SELECT n FROM d) AS d, (SELECT count(*) FROM e) AS e, (SELECT n FROM f) AS f",
    });
    assert.deepEqual(data.row, { a: 3, b: 4, c: 3, d: 5, e: 2, f: 7 });
  });
});

test("hashing and dropping also apply to rows from an earlier node", async () => {
  await withProject({}, async ({ query }) => {
    const rows = [{ store: "Kemang", email: "ana@example.com", phone: "0812" }];
    const data = await query({ tables: { r: { rows, hash_columns: ["email"], drop_columns: ["phone"] } }, sql: "SELECT * FROM r" });
    assert.match(data.row.email, /^[0-9a-f]{32}$/);
    assert.ok(!("phone" in data.row));
    assert.ok(!JSON.stringify(data).includes("ana@example.com"));
  });
});

test("flags and parameters of the wrong type are refused, not guessed", async () => {
  await withProject({}, async ({ query }) => {
    await assert.rejects(query({ tables: { s: { path: "data/sales.csv", header: "false" } }, sql: "SELECT 1" }), (error) => error.kind === "invalid_input" && /header/.test(error.message));
    await assert.rejects(query({ tables: { s: { path: "data/nope.csv", optional: "true", columns: ["a"] } }, sql: "SELECT 1" }), (error) => error.kind === "invalid_input" && /optional/.test(error.message));
    await assert.rejects(query({ params: { a: { b: 1 } }, sql: "SELECT $a" }), (error) => error.kind === "invalid_input" && /params\.a/.test(error.message));
    await assert.rejects(query({ params: { a: [1] }, sql: "SELECT $a" }), (error) => error.kind === "invalid_input" && /list/.test(error.message));
    await assert.rejects(query({ sql: "SELECT 1", max_rows: 0 }), (error) => error.kind === "invalid_input");
    await assert.rejects(query({ sql: "SELECT 1", max_rows: 100001 }), (error) => error.kind === "invalid_input");
    assert.equal((await query({ params: { a: null }, sql: "SELECT $a IS NULL AS isnull" })).value, true);
  });
});

test("a symlink or a glob cannot reach outside the allowed directories", async () => {
  await withProject({}, async ({ query, projectDirectory, outsideDirectory }) => {
    await symlink(outsideDirectory, join(projectDirectory, "data", "link"));
    await symlink(join(outsideDirectory, "secret.csv"), join(projectDirectory, "data", "leak.csv"));
    for (const path of ["data/leak.csv", "data/link/secret.csv", "data/link/*.csv", "data/leak*.csv", "data/*/secret.csv", "data/../../outside/*.csv", "/*.csv"]) {
      await assert.rejects(query({ tables: { s: path }, sql: "SELECT * FROM s" }), (error) => ["not_found", "permission_denied"].includes(error.kind), path);
    }
    await assert.rejects(query({ sql: "SELECT * FROM read_text('/etc/passwd')" }), (error) => error.kind === "permission_denied");
    await assert.rejects(query({ sql: "SELECT * FROM read_csv('http://127.0.0.1:1/x.csv')" }), (error) => error.kind === "permission_denied");
    await assert.rejects(query({ sql: "CREATE PERSISTENT SECRET s (TYPE S3, KEY_ID 'a', SECRET 'b'); SELECT 1" }), (error) => error.kind === "permission_denied");
  });
});

test("DUCKDB_ALLOWED_DIRS lists several directories, ~ expanded, and a relative one is refused", () => {
  assert.deepEqual(resolveSettings({ DUCKDB_ALLOWED_DIRS: "/data/a, /data/b", HOME: "/home/x" }).allowedDirectories, [resolve("/data/a"), resolve("/data/b")]);
  assert.deepEqual(resolveSettings({ DUCKDB_ALLOWED_DIRS: "~/reports", HOME: "/home/x" }).allowedDirectories, [join("/home/x", "reports")]);
  assert.deepEqual(resolveSettings({}).allowedDirectories, []);
});

test("environment limits are validated", () => {
  assert.throws(() => resolveSettings({ DUCKDB_THREADS: "0" }), (error) => error.kind === "invalid_input" && /DUCKDB_THREADS/.test(error.message));
  assert.throws(() => resolveSettings({ DUCKDB_TIMEOUT_MS: "abc" }), (error) => error.kind === "invalid_input");
  assert.throws(() => resolveSettings({ DUCKDB_MAX_MEMORY_MB: "10" }), (error) => error.kind === "invalid_input");
  assert.throws(() => resolveSettings({ DUCKDB_ALLOWED_DIRS: "relative/dir" }), (error) => error.kind === "invalid_input");
  assert.equal(resolveSettings({}).timeoutMs, 300000);
});

test("a cancelled call stops the query", async () => {
  await withProject({}, async ({ runOperation, projectDirectory }) => {
    const controller = new AbortController();
    const pending = runOperation("query", { sql: "SELECT sum(hash(a.range * b.range)) FROM range(100000) a, range(100000) b" }, { source: "node", workflowDir: join(projectDirectory, "workflows"), signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    await assert.rejects(pending, (error) => error.kind === "cancelled");
  });
});

test("keep_columns is an allowlist: the other columns never reach the SQL, and a hash applies to a kept column", async () => {
  await withProject({}, async ({ query }) => {
    const kept = await query({
      tables: { sales: { path: "data/sales.csv", keep_columns: ["store", "customer_email", "amount"], hash_columns: ["customer_email"] } },
      sql: "SELECT count(DISTINCT customer_email) AS customers, sum(amount) AS revenue FROM sales",
    });
    assert.equal(kept.row.customers, 4);
    assert.equal(kept.row.revenue, 475.5);
    await assert.rejects(
      query({ tables: { sales: { path: "data/sales.csv", keep_columns: ["store", "amount"] } }, sql: "SELECT customer_email FROM sales" }),
      (error) => error.kind === "invalid_input" && /customer_email/.test(error.message),
    );
    const rows = await query({ tables: { sheet: { rows: [{ store: "Kemang", note: "x@y.test", amount: 3 }], keep_columns: ["store", "amount"] } }, sql: "SELECT * FROM sheet" });
    assert.deepEqual(rows.columns.map((column) => column.name), ["store", "amount"]);
  });
});

test("keep_columns refuses a kept column that is also dropped and a hash of a column it does not keep", async () => {
  await withProject({}, async ({ query }) => {
    await assert.rejects(
      query({ tables: { sales: { path: "data/sales.csv", keep_columns: ["store"], drop_columns: ["store"] } }, sql: "SELECT 1" }),
      (error) => error.kind === "invalid_input" && /both `keep_columns` and `drop_columns`/.test(error.message),
    );
    await assert.rejects(
      query({ tables: { sales: { path: "data/sales.csv", keep_columns: ["store"], hash_columns: ["customer_email"] } }, sql: "SELECT 1" }),
      (error) => error.kind === "invalid_input" && /does not keep/.test(error.message),
    );
  });
});
