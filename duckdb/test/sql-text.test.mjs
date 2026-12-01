import { test } from "node:test";
import assert from "node:assert/strict";
import { splitStatements } from "../lib/sql-text.mjs";
import { inferColumns } from "../lib/tables.mjs";

test("statements split at semicolons outside strings, names and comments", () => {
  assert.deepEqual(splitStatements("CREATE MACRO f(x) AS x + 1;\nSELECT 'a;b' AS \"c;d\" -- e;f\n; /* g; */ SELECT $$h;i$$, $month;"), [
    "CREATE MACRO f(x) AS x + 1",
    "SELECT 'a;b' AS \"c;d\" -- e;f",
    "/* g; */ SELECT $$h;i$$, $month",
  ]);
  assert.deepEqual(splitStatements("SELECT 'it''s'; ; -- only a comment\n"), ["SELECT 'it''s'"]);
  assert.deepEqual(splitStatements(" ; -- nothing\n"), []);
});

test("column types are inferred from every value of a column", () => {
  assert.deepEqual(inferColumns([{ a: 1, b: true, c: "x" }, { a: 2.5, b: null, c: 3 }, { d: null }], "t"), [
    { name: "a", type: "DOUBLE" },
    { name: "b", type: "BOOLEAN" },
    { name: "c", type: "VARCHAR" },
    { name: "d", type: "VARCHAR" },
  ]);
  assert.deepEqual(inferColumns([[1], [2, "x"]], "t").map((column) => column.name), ["column_1", "column_2"]);
  assert.throws(() => inferColumns([{ row_number: 1 }], "t"), /row_number/);
  assert.deepEqual(inferColumns(["a", 1], "t"), [{ name: "value", type: "VARCHAR" }]);
  assert.throws(() => inferColumns([() => 1], "t"), /single value/);
  assert.throws(() => inferColumns("x", "t"), /must be a list/);
});
