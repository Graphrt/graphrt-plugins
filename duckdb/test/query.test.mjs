import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { withProject } from "./helpers.mjs";

const SALES = { sales: { path: "data/sales.csv", hash_columns: ["customer_email"] } };

test("named queries run in order, read params and each other's results, and build nested JSON", async () => {
  await withProject({
    files: {
      "metrics/stores.sql": [
        "-- Revenue per store in the month",
        "CREATE MACRO share(part, whole) AS CASE WHEN whole = 0 THEN NULL ELSE part / whole END;",
        "SELECT store, count(DISTINCT customer_email) AS customers, sum(amount) AS revenue",
        "FROM sales WHERE strftime(CAST(day AS DATE), '%Y-%m') = $month GROUP BY store ORDER BY revenue DESC;",
      ].join("\n"),
    },
  }, async ({ query }) => {
    const data = await query({
      tables: SALES,
      params: { month: "2026-10" },
      queries: [{ name: "stores", file: "metrics/stores.sql" }],
      sql: "SELECT {'top': first(store ORDER BY revenue DESC), 'stores': list({'store': store, 'share': share(revenue, (SELECT sum(revenue) FROM stores))}), 'n': count(*)} AS facts FROM stores",
    });
    assert.deepEqual(data.tables, ["sales"]);
    assert.deepEqual(data.results.stores.rows, [
      { store: "Kemang", customers: 2, revenue: 200.5 },
      { store: "Sudirman", customers: 1, revenue: 200 },
      { store: "Dago", customers: 1, revenue: 45 },
    ]);
    assert.equal(data.results.stores.row_count, 3);
    assert.equal(data.value.top, "Kemang");
    assert.equal(data.value.n, 3);
    assert.equal(data.row.facts.stores.length, 3);
    assert.equal(data.truncated, false);
  });
});

test("hashed columns can be counted but never read, dropped columns are gone", async () => {
  await withProject({}, async ({ query }) => {
    const hashed = await query({ tables: SALES, sql: "SELECT customer_email FROM sales ORDER BY customer_email" });
    for (const row of hashed.rows) assert.match(row.customer_email, /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(hashed).includes("@example.com"));
    const counted = await query({ tables: SALES, sql: "SELECT count(DISTINCT customer_email) AS customers FROM sales" });
    assert.equal(counted.value, 4);
    await assert.rejects(
      query({ tables: { sales: { path: "data/sales.csv", drop_columns: ["customer_email"] } }, sql: "SELECT customer_email FROM sales" }),
      (error) => error.kind === "invalid_input" && /customer_email/.test(error.message),
    );
  });
});

test("rows from an earlier node become a table: arrays as column_N with row_number, text where types mix", async () => {
  await withProject({}, async ({ query }) => {
    const sheet = [["Store", "Revenue", "Open"], ["Kemang", 120.5, true], ["Dago", "-", false], [null, 0.1 + 0.2]];
    const data = await query({
      tables: { sheet: { rows: sheet } },
      sql: "SELECT row_number, column_1, column_2, TRY_CAST(column_2 AS DOUBLE) AS revenue, typeof(column_3) AS open_type FROM sheet ORDER BY row_number",
    });
    assert.deepEqual(data.rows.map((row) => row.row_number), [1, 2, 3, 4]);
    assert.equal(data.rows[1].revenue, 120.5);
    assert.equal(data.rows[2].revenue, null);
    assert.equal(data.rows[3].revenue, 0.1 + 0.2, "a number in a text column comes back exactly");
    assert.equal(data.rows[0].open_type, "VARCHAR");
    const objects = await query({ tables: { stores: { rows: [{ store: "Kemang", open: true }, { store: "Dago", open: false, note: "new" }] } }, sql: "SELECT * FROM stores" });
    assert.deepEqual(objects.columns.map((column) => `${column.name}:${column.type}`), ["store:VARCHAR", "open:BOOLEAN", "note:VARCHAR", "row_number:INTEGER"]);
  });
});

test("the SQL can read only the allowed directories and never writes", async () => {
  await withProject({}, async ({ query, outsideDirectory }) => {
    const secret = join(outsideDirectory, "secret.csv");
    await assert.rejects(query({ sql: `SELECT * FROM read_csv('${secret}')` }), (error) => error.kind === "permission_denied");
    await assert.rejects(query({ tables: { s: secret }, sql: "SELECT 1" }), (error) => error.kind === "not_found");
    await assert.rejects(query({ tables: { s: "../outside/secret.csv" }, sql: "SELECT 1" }), (error) => error.kind === "not_found");
    for (const statement of ["COPY (SELECT 1) TO 'data/out.csv'", "ATTACH 'data/x.db'", "SET enable_external_access = true", "INSTALL excel", "CREATE TABLE t (a INT); INSERT INTO t VALUES (1)"]) {
      await assert.rejects(query({ sql: statement }), (error) => ["permission_denied", "invalid_input"].includes(error.kind), statement);
    }
    await assert.rejects(query({ sql: "SELECT 1; SELECT 2" }), (error) => error.kind === "permission_denied" && /statement 1/.test(error.message));
  });
});

test("an optional file that is missing is an empty table with its columns", async () => {
  await withProject({}, async ({ query }) => {
    const data = await query({
      tables: {
        refunds: { path: "data/refunds.csv", optional: true, columns: ["store", "amount"] },
        archive: { path: "data/archive-*.parquet", optional: true, columns: ["store"] },
      },
      sql: "SELECT (SELECT count(*) FROM refunds) AS refunds, (SELECT count(*) FROM archive) AS archived",
    });
    assert.deepEqual(data.row, { refunds: 0, archived: 0 });
    await assert.rejects(query({ tables: { refunds: { path: "data/refunds.csv", optional: true } }, sql: "SELECT 1" }), (error) => error.kind === "invalid_input" && /columns/.test(error.message));
    await assert.rejects(query({ tables: { refunds: "data/refunds.csv" }, sql: "SELECT 1" }), (error) => error.kind === "not_found");
  });
});

test("parameters are named and must all be given", async () => {
  await withProject({}, async ({ query }) => {
    assert.equal((await query({ params: { month: "2026-10", top: 3 }, sql: "SELECT $month || ':' || $top AS x" })).value, "2026-10:3");
    await assert.rejects(query({ sql: "SELECT $month" }), (error) => error.kind === "invalid_input" && /\$month/.test(error.message));
    await assert.rejects(query({ params: { a: 1 }, sql: "SELECT ?" }), (error) => error.kind === "invalid_input");
  });
});

test("results are capped by max_rows and by DUCKDB_MAX_RESULT_BYTES", async () => {
  await withProject({ environment: { DUCKDB_MAX_RESULT_BYTES: "2000" } }, async ({ query }) => {
    const capped = await query({ sql: "SELECT range AS n FROM range(50)", max_rows: 10 });
    assert.equal(capped.row_count, 10);
    assert.equal(capped.truncated_reason, "max_rows");
    const big = await query({ sql: "SELECT repeat('x', 300) AS t FROM range(50)" });
    assert.ok(big.row_count < 10);
    assert.equal(big.truncated_reason, "max_result_bytes");
  });
});

test("a JSON value comes back as JSON, a big integer as text", async () => {
  await withProject({}, async ({ query }) => {
    const data = await query({ sql: "SELECT json_object('a', 1) AS j, {'k': '{\"x\": [1]}'::JSON} AS s, 9007199254740993::BIGINT AS big, 12.5::DECIMAL(5,2) AS d, DATE '2026-10-01' AS day" });
    assert.deepEqual(data.row, { j: { a: 1 }, s: { k: { x: [1] } }, big: "9007199254740993", d: 12.5, day: "2026-10-01" });
  });
});

test("a slow query stops at DUCKDB_TIMEOUT_MS", async () => {
  await withProject({ environment: { DUCKDB_TIMEOUT_MS: "1000" } }, async ({ query }) => {
    await assert.rejects(query({ sql: "SELECT sum(hash(a.range * b.range)) FROM range(100000) a, range(100000) b" }), (error) => error.kind === "timeout");
  });
});

test("without DUCKDB_ALLOWED_DIRS a node reads its project folder, other calls need the variable", async () => {
  await withProject({}, async ({ query, runOperation, projectDirectory }) => {
    assert.equal((await query({ tables: { s: "data/sales.csv" }, sql: "SELECT count(*) FROM s" })).value, 5);
    await assert.rejects(runOperation("query", { sql: "SELECT 1" }, { source: "node" }), (error) => error.kind === "setup_required");
    await assert.rejects(runOperation("query", { sql: "SELECT 1" }, { source: "tool" }), (error) => error.kind === "invalid_input" && /Unknown operation/.test(error.message));
    const configured = await query({ tables: { s: join(projectDirectory, "data", "sales.csv") }, sql: "SELECT count(*) FROM s" });
    assert.equal(configured.value, 5);
  });
});

test("the configuration is checked before anything runs", async () => {
  await withProject({}, async ({ query }) => {
    await assert.rejects(query({}), (error) => error.kind === "invalid_input");
    await assert.rejects(query({ sql: "SELECT 1", file: "metrics/x.sql" }), (error) => error.kind === "invalid_input");
    await assert.rejects(query({ queries: [{ name: "a", sql: "SELECT 1" }, { name: "a", sql: "SELECT 2" }] }), (error) => /Two queries/.test(error.message));
    await assert.rejects(query({ tables: SALES, queries: [{ name: "sales", sql: "SELECT 1" }] }), (error) => /name of a table/.test(error.message));
    await assert.rejects(query({ queries: [{ name: "bad name", sql: "SELECT 1" }] }), (error) => error.kind === "invalid_input");
    await assert.rejects(query({ tables: { s: { path: "data/sales.csv", rows: [] } }, sql: "SELECT 1" }), (error) => error.kind === "invalid_input");
    await assert.rejects(query({ file: "data/sales.csv" }), (error) => error.kind === "invalid_input" && /\.sql/.test(error.message));
  });
});

test("rows of single values are a table with one column `value`, JSON texts included", async () => {
  await withProject({}, async ({ query }) => {
    const data = await query({
      tables: { results: { rows: ['{"store": "Kemang", "revenue": 200.5}', '{"store": "Dago", "revenue": 45}'] } },
      sql: "SELECT row_number, value::JSON->>'store' AS store, CAST(value::JSON->>'revenue' AS DOUBLE) AS revenue FROM results ORDER BY row_number",
    });
    assert.deepEqual(data.rows, [{ row_number: 1, store: "Kemang", revenue: 200.5 }, { row_number: 2, store: "Dago", revenue: 45 }]);
  });
});

test("format files lists the files of a glob without reading them", async () => {
  await withProject({ files: { "decks/report-2026-09.pptx": "x", "decks/report-2026-10.pptx": "y" } }, async ({ query, projectDirectory }) => {
    const data = await query({ tables: { decks: { path: "decks/report-*.pptx", format: "files" } }, sql: "SELECT name, path FROM decks ORDER BY name" });
    assert.deepEqual(data.rows.map((row) => row.name), ["report-2026-09.pptx", "report-2026-10.pptx"]);
    assert.equal(data.rows[0].path, join(projectDirectory, "decks", "report-2026-09.pptx"));
    const none = await query({ tables: { decks: { path: "decks/none-*.pptx", format: "files", optional: true, columns: ["path", "name"] } }, sql: "SELECT count(*) FROM decks" });
    assert.equal(none.value, 0);
  });
});
