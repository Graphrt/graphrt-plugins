"""Tests of the sql-lint plugin. They need sqlglot (requirements.txt) and skip without it.

Run: python3 -m unittest discover -s test -p 'test_*.py'
"""

import asyncio
import importlib.util
import json
import os
import subprocess
import sys
import unittest

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PLUGIN_DIR)

HAS_SQLGLOT = importlib.util.find_spec("sqlglot") is not None

if HAS_SQLGLOT:
    import lint  # noqa: E402

SHOP = "acme-prod"
ORDERS = f"`{SHOP}.sales.orders`"
CUSTOMERS = f"`{SHOP}.crm.customers`"
KNOWN = ["sales.orders", "crm.customers", "crm.Segments", "crm.control_*"]

REFERENCE = f"""
SELECT COUNT(DISTINCT c.email) AS buyers
FROM {CUSTOMERS} c
JOIN {ORDERS} o ON LOWER(c.email) = LOWER(o.customer_email)
WHERE c.store = 'Store North' AND o.paid = 1
"""


def rules(**overrides):
    values = dict(known_tables=KNOWN, require_qualified=True, allowed_projects=[SHOP], table_case="error",
                  sensitive_tables=["crm.customers"], sensitive_columns=["*email*", "phone"])
    values.update(overrides)
    return lint.Rules(**values)


def rule_ids(result):
    return [issue["rule"] for issue in result["issues"]]


@unittest.skipUnless(HAS_SQLGLOT, "sqlglot is not installed")
class AnalyzeTest(unittest.TestCase):
    def test_a_documented_aggregate_query_passes(self):
        result = lint.analyze(REFERENCE, "bigquery", rules())
        self.assertTrue(result["passed"], result["notes"])
        self.assertTrue(result["aggregated"])
        self.assertEqual(result["tables"], [f"{SHOP}.crm.customers", f"{SHOP}.sales.orders"])
        self.assertIn("customer_email = email", result["structure"]["join_keys"])
        self.assertIn("store = 'store north'", result["structure"]["filters"])
        self.assertIn("paid = 1", result["structure"]["filters"])
        self.assertEqual(result["structure"]["aggregates"], ["count(distinct email)"])
        self.assertEqual(result["structure"]["output_columns"], ["buyers"])

    def test_parse_errors_name_the_line(self):
        result = lint.analyze("SELECT a,\nFROM WHERE", "bigquery", rules())
        self.assertFalse(result["passed"])
        self.assertFalse(result["valid"])
        self.assertEqual(rule_ids(result), ["parse_error"])
        self.assertIn("line", result["issues"][0]["message"])

    def test_unknown_unqualified_and_foreign_tables(self):
        sql = f"SELECT COUNT(*) AS n FROM crm.customers JOIN `other.sales.orders` USING (id) JOIN {SHOP}.crm.leads USING (id)"
        result = lint.analyze(sql, "bigquery", rules())
        ids = rule_ids(result)
        self.assertIn("unqualified_table", ids)
        self.assertIn("project_not_allowed", ids)
        self.assertIn("unknown_table", ids)
        self.assertEqual([i["found"] for i in result["issues"] if i["rule"] == "unknown_table"],
                         [f"{SHOP}.crm.leads"])

    def test_wildcards_and_case(self):
        ok = lint.analyze(f"SELECT COUNT(*) AS n FROM `{SHOP}.crm.control_202610`", "bigquery", rules())
        self.assertTrue(ok["passed"], ok["notes"])
        wrong_case = lint.analyze(f"SELECT COUNT(*) AS n FROM `{SHOP}.crm.segments`", "bigquery", rules())
        self.assertEqual(rule_ids(wrong_case), ["table_case"])
        self.assertIn("crm.Segments", wrong_case["issues"][0]["message"])
        warned = lint.analyze(f"SELECT COUNT(*) AS n FROM `{SHOP}.crm.segments`", "bigquery",
                              rules(table_case="warning"))
        self.assertTrue(warned["passed"])
        self.assertEqual(warned["warnings"], 1)

    def test_ctes_are_not_tables(self):
        sql = f"WITH orders AS (SELECT * FROM {ORDERS} WHERE paid = 1) SELECT COUNT(*) AS n FROM orders"
        result = lint.analyze(sql, "bigquery", rules())
        self.assertEqual(result["tables"], [f"{SHOP}.sales.orders"])
        self.assertTrue(result["passed"], result["notes"])

    def test_select_star_over_personal_data_in_row_output(self):
        result = lint.analyze(f"SELECT * FROM {CUSTOMERS} WHERE store = 'x'", "bigquery", rules())
        self.assertIn("select_star_sensitive", rule_ids(result))
        self.assertFalse(result["passed"])
        aggregated = lint.analyze(
            f"WITH c AS (SELECT * FROM {CUSTOMERS}) SELECT store, COUNT(*) AS n FROM c GROUP BY store",
            "bigquery", rules())
        self.assertTrue(aggregated["passed"], aggregated["notes"])

    def test_personal_columns_in_row_output_warn(self):
        result = lint.analyze(f"SELECT c.email, c.store FROM {CUSTOMERS} c", "bigquery", rules())
        self.assertTrue(result["passed"])
        self.assertEqual(rule_ids(result), ["sensitive_output"])
        counted = lint.analyze(f"SELECT COUNT(DISTINCT email) AS n FROM {CUSTOMERS}", "bigquery", rules())
        self.assertEqual(rule_ids(counted), [])

    def test_writes_are_refused(self):
        result = lint.analyze(f"DELETE FROM {ORDERS} WHERE paid = 0", "bigquery", rules())
        self.assertIn("statement_not_allowed", rule_ids(result))
        allowed = lint.analyze(f"DELETE FROM {ORDERS} WHERE paid = 0", "bigquery", rules(read_only=False))
        self.assertNotIn("statement_not_allowed", rule_ids(allowed))

    def test_declared_variables_become_literals(self):
        sql = f"""
        DECLARE p_store STRING DEFAULT 'Store North';
        DECLARE p_start DATE DEFAULT DATE '2026-01-01';
        SELECT COUNT(*) AS n FROM {CUSTOMERS} WHERE store = p_store AND created >= p_start
        """
        result = lint.analyze(sql, "bigquery", rules())
        self.assertTrue(result["passed"], result["notes"])
        self.assertIn("store = 'store north'", result["structure"]["filters"])
        self.assertIn("created >= date '2026-01-01'", result["structure"]["filters"])
        self.assertNotIn("p_store", result["columns"])

    def test_struct_fields_keep_their_path(self):
        sql = f"SELECT COUNT(*) AS n FROM {CUSTOMERS} s WHERE s.consent.state = 'subscribed'"
        result = lint.analyze(sql, "bigquery", rules())
        self.assertIn("consent.state = 'subscribed'", result["structure"]["filters"])

    def test_markdown_code_blocks(self):
        text = f"Two queries:\n\n```sql\n{REFERENCE}\n```\n\nand\n\n```sql\nSELECT 1 AS one\n```\n"
        first = lint.analyze(text, "bigquery", rules(), block=0)
        self.assertEqual(first["structure"]["output_columns"], ["buyers"])
        both = lint.analyze(text, "bigquery", rules())
        self.assertEqual(both["statement_types"], ["Select", "Select"])
        with self.assertRaises(lint.LintError):
            lint.analyze(text, "bigquery", rules(), block=5)

    def test_unknown_dialect(self):
        with self.assertRaises(lint.LintError):
            lint.analyze("SELECT 1", "nosuchsql", rules())


@unittest.skipUnless(HAS_SQLGLOT, "sqlglot is not installed")
class CompareTest(unittest.TestCase):
    def test_same_query_in_another_style_scores_one(self):
        restyled = f"""
        WITH c AS (SELECT LOWER(TRIM(email)) AS email FROM {CUSTOMERS} WHERE store = 'Store North')
        SELECT COUNT(DISTINCT c.email) AS buyer_count
        FROM c INNER JOIN {ORDERS} AS o ON c.email = LOWER(o.customer_email)
        WHERE o.paid = 1
        """
        result = lint.compare(restyled, REFERENCE)
        self.assertEqual(result["score"], 1.0, result["notes"])
        self.assertEqual(result["dimensions"]["output_columns"]["only_sql"], ["buyer_count"])

    def test_missing_filter_and_other_value(self):
        other = f"""
        SELECT COUNT(DISTINCT c.email) AS buyers
        FROM {CUSTOMERS} c JOIN {ORDERS} o ON LOWER(c.email) = LOWER(o.customer_email)
        WHERE c.store = 'Store South'
        """
        result = lint.compare(other, REFERENCE)
        filters = result["dimensions"]["filters"]
        self.assertEqual(filters["same_column_other_value"], ["store = 'store north'"])
        self.assertAlmostEqual(filters["score"], 0.25)
        self.assertLess(result["score"], 1.0)
        self.assertIn("missing", result["notes"])

    def test_sql_that_does_not_parse_scores_zero(self):
        result = lint.compare("SELECT FROM WHERE", REFERENCE)
        self.assertEqual(result["score"], 0.0)
        self.assertFalse(result["valid"])

    def test_reference_must_parse(self):
        with self.assertRaises(lint.LintError):
            lint.compare(REFERENCE, "SELECT FROM WHERE")

    def test_weights(self):
        result = lint.compare(f"SELECT COUNT(*) AS n FROM {CUSTOMERS} c", REFERENCE, weights={"tables": 1})
        self.assertAlmostEqual(result["score"], 0.5)
        with self.assertRaises(lint.LintError):
            lint.compare(REFERENCE, REFERENCE, weights={"style": 1})


@unittest.skipUnless(HAS_SQLGLOT, "sqlglot is not installed")
class ProtocolTest(unittest.TestCase):
    """The plugin over its JSON-RPC protocol, as graphrt runs it."""

    def call(self, messages):
        process = subprocess.run([sys.executable, "-u", "plugin.py"], cwd=PLUGIN_DIR, capture_output=True,
                                 text=True, input="".join(json.dumps(m) + "\n" for m in messages), timeout=60)
        return [json.loads(line) for line in process.stdout.splitlines() if line.strip()]

    def test_check_node(self):
        replies = self.call([
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocol_version": 1}},
            {"jsonrpc": "2.0", "id": 2, "method": "node.run", "params": {
                "kind": "sql-lint.check", "node_id": "check", "run_id": "r",
                "config": {"sql": REFERENCE, "known_tables": json.dumps(KNOWN), "require_qualified": "true"}}},
        ])
        result = next(r for r in replies if r.get("id") == 2)
        self.assertIn("result", result, result)
        outputs = result["result"]["outputs"]
        self.assertTrue(outputs["passed"], outputs["notes"])

    def test_check_node_on_fail_error(self):
        replies = self.call([
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocol_version": 1}},
            {"jsonrpc": "2.0", "id": 2, "method": "node.run", "params": {
                "kind": "sql-lint.check", "node_id": "check", "run_id": "r",
                "config": {"sql": "SELECT * FROM nowhere", "known_tables": "crm.customers", "on_fail": "error"}}},
        ])
        result = next(r for r in replies if r.get("id") == 2)
        self.assertIn("error", result, result)
        self.assertEqual(result["error"]["data"]["kind"], "sql_check")

    def test_compare_node(self):
        replies = self.call([
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocol_version": 1}},
            {"jsonrpc": "2.0", "id": 2, "method": "node.run", "params": {
                "kind": "sql-lint.compare", "node_id": "compare", "run_id": "r",
                "config": {"sql": REFERENCE, "reference": REFERENCE}}},
        ])
        result = next(r for r in replies if r.get("id") == 2)
        self.assertIn("result", result, result)
        self.assertEqual(result["result"]["outputs"]["score"], 1.0)

    def test_bad_options_are_invalid_config(self):
        for config in ({"sql": "SELECT 1", "max_statements": "0"}, {"sql": "SELECT 1", "on_fail": "boom"},
                       {"sql": "SELECT 1", "table_case": "loud"}, {"sql": "SELECT 1", "dialect": "nope"}):
            replies = self.call([
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocol_version": 1}},
                {"jsonrpc": "2.0", "id": 2, "method": "node.run", "params": {
                    "kind": "sql-lint.check", "node_id": "check", "run_id": "r", "config": config}},
            ])
            result = next(r for r in replies if r.get("id") == 2)
            self.assertIn("error", result, config)
            self.assertEqual(result["error"]["data"]["kind"], "invalid_config", config)

    def test_oversized_and_deeply_nested_sql_fail_cleanly(self):
        with self.assertRaises(lint.LintError) as raised:
            lint.analyze("SELECT 1 -- " + "x" * lint.MAX_SQL_CHARS)
        self.assertEqual(raised.exception.kind, "invalid_input")
        nested = "SELECT " + "(" * 3000 + "1" + ")" * 3000
        outcome = lint.analyze(nested)
        self.assertFalse(outcome["passed"])
        self.assertEqual(outcome["issues"][0]["rule"], "parse_error")
        self.assertIn("nested too deeply", outcome["issues"][0]["message"])


if __name__ == "__main__":
    unittest.main()
