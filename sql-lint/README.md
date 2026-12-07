# sql-lint

**Status:** beta · **ToS risk:** none. Local only; unit-tested against sqlglot and over the plugin protocol, and run end to end through graphrt on generated BigQuery SQL during the build. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that **checks SQL before anyone runs it** and **compares two
queries by what they do**, with [sqlglot](https://github.com/tobymao/sqlglot) on this machine. It contacts no
database and needs no credentials, so a model's draft query can be checked (and sent back for a revision) before a
person with access runs it, and generated queries can be scored against the queries an analyst wrote.

## Features
- **`check`:** parses the SQL in a dialect (`bigquery` by default, any sqlglot dialect) and reports `issues` in the
  shape of `text-check` issues (`{field, rule, severity, message, found}`), `passed`, `notes` (one issue per line,
  ready for a revision prompt) and what the SQL reads: `tables` (CTE names left out), `columns`, `aggregated`
  (one row per group) and `structure` (`tables`, `filters`, `join_keys`, `aggregates`, `group_by`,
  `output_columns`). Rules, all optional:

  | Rule | Severity | When |
  |------|----------|------|
  | `parse_error` | error | The SQL does not parse (the message names the line and column) |
  | `statement_not_allowed` | error | `read_only` (default) and a statement other than a query, `DECLARE` or `SET` |
  | `no_query`, `too_many_statements` | error | No SELECT, or more than `max_statements` |
  | `unknown_table` | error | `known_tables` is set and the table is not in it (`dataset.table` or `project.dataset.table`, `*` wildcards) |
  | `table_case` | `table_case` (warning) | The table is known in another case (BigQuery names are case sensitive) |
  | `unqualified_table` | error | `require_qualified` and a table without `project.dataset.` |
  | `project_not_allowed` | error | `allowed_projects` is set and the table is in another project |
  | `select_star_sensitive` | error | `SELECT *` over a `sensitive_tables` table, and the output is not aggregated |
  | `sensitive_output` | warning | The output shows `sensitive_columns` (patterns such as `*email*`) row by row, outside an aggregate |

- **`compare`:** the structure of `sql` against a `reference` query: tables (project left out), filters that
  compare a column with constants (anywhere: WHERE, JOIN ON, HAVING, QUALIFY, IF and CASE conditions), join keys,
  aggregates and output columns. Each dimension gets the share of the reference the SQL covers (`score`), its
  `precision` and the items in `both`, `only_reference` and `only_sql`. A filter on the same column with another
  value counts half. `score` is the weighted mean over the dimensions the reference has (tables 0.35, filters 0.3,
  join keys 0.15, aggregates 0.2; output columns are reported, not scored).
- **Spelling does not matter:** `LOWER`, `TRIM`, `CAST` and `DATE` around a column, table aliases, CTEs,
  `DATE '2026-01-01'` against `'2026-01-01'`, and BigQuery script variables (`DECLARE p_store STRING DEFAULT 'North'`
  then `WHERE store = p_store` is the filter `store = 'north'`).
- **Markdown in, SQL out:** `sql` and `reference` may be Markdown (a model's answer, a documentation page); the
  ```` ```sql ```` code blocks are the SQL, and `block` / `reference_block` pick one (0 = first).

## Prerequisites
- graphrt 0.10.0 or newer: graphrt prepares the Python environment itself (`environment` in the manifest:
  CPython 3.12.8 and the hashed `requirements.txt` with sqlglot, installed from wheels with a pinned `uv`).

## Installation
```bash
graphrt plugin install sql-lint
graphrt plugin prepare sql-lint      # optional: build the Python environment ahead of the first run
```

## Configuration
None. The plugin asks graphrt for no network access, no secrets and no files.

## Credentials
None. Nothing is read from the environment and nothing is sent anywhere.

## Pricing
Free. The SQL is parsed on this machine; no paid service is called.

## Agent policy
Both operations only read their input and return a result: no writes, no network, no files. They are offered to
agents as tools without any opt-in, and none is node only. A call may carry at most 500,000 characters of SQL
(`invalid_input` above that), and SQL nested too deeply to parse is reported as a `parse_error` issue.

## Quick Start
```bash
graphrt run sql-lint/example.yaml --plugins . -i sql="SELECT COUNT(*) AS n FROM \`shop-prod.sales.orders\` WHERE paid = 1"
```

## Usage
A model writes a query from documentation; the check sends it back while it reads undocumented tables:

```yaml
- id: check
  type: sql-lint.check
  sql: "{{#write.structured_output.sql#}}"
  dialect: bigquery
  known_tables: "{{#catalog.tables#}}"        # a list from an earlier node, or written here
  require_qualified: true
  allowed_projects: [shop-prod]
  table_case: error
  sensitive_tables: [crm.customers]
  sensitive_columns: ["*email*", "*phone*"]
- id: ok
  type: if-else
  cases:
    - case_id: passed
      logical_operator: and
      conditions: [{ variable_selector: [check, passed], comparison_operator: is, value: "true" }]
```

Scoring a generated query against the analyst's query of a documentation page (its second SQL block):

```yaml
- id: score
  type: sql-lint.compare
  sql: "{{#write.structured_output.sql#}}"
  reference: "{{#read_doc.content#}}"
  reference_block: 1
```

`{{#score.score#}}` is the weighted score and `{{#score.notes#}}` says per dimension what is missing or extra.

## Safety
- **Nothing runs:** the SQL is parsed, never executed, and the plugin has no network access. A query that passes
  can still be expensive or wrong; run it with a dry run (for BigQuery, the `bigquery` plugin's `dry_run: true`)
  before running it for real.
- **Static checks are a floor, not a boundary:** `select_star_sensitive` and `sensitive_output` see the SQL text
  only (a column renamed with an alias or hidden in an expression is not followed), and `read_only` is a check of
  the statement types, not a permission. Give the account that runs the query read-only access.

## Errors
| Kind | When |
|------|------|
| `invalid_config` | A bad option (unknown dialect, weights, `table_case`, a list that is not a list) |
| `invalid_input` | `block` out of range, SQL longer than 500,000 characters, or a reference that does not parse |
| `sql_check` | `on_fail: error` and the SQL has an issue of severity error |

## Moving to stable
`sql-lint` stays `beta` until someone runs it against a real account and reports it in the PR that promotes it: the read operations, and the write operations where a test or sandbox account makes that safe, with the date. See [Promoting status labels](../CONTRIBUTING.md#promoting-status-labels).

## Changelog
All notable changes to this plugin. Versions match the `sql-lint-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [1.0.0-beta.1] - Unreleased

#### Changed
- Audited for input validation, agent-tool limits and error handling. Released as `1.0.0-beta.1` (beta channel only): the unit tests use fakes and the only live check was an invalid credential, so it is not `stable` yet.

### [0.1.0] - Unreleased

#### Added
- First release: `check` (parse errors, documented, qualified and allowed tables, table case, read-only statements,
  SELECT * and personal columns in row-level outputs, the structure of the SQL) and `compare` (tables, filters,
  join keys and aggregates of two queries, scored).

## License
Apache-2.0
