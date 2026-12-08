# duckdb

**Status:** stable · **ToS risk:** none. Local only; the tests run the real DuckDB engine on temporary files (2026-12-01). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that runs **SQL over local files and over rows from earlier
nodes** with [DuckDB](https://duckdb.org) (`@duckdb/node-api`). A workflow reads CSV, TSV, Parquet and JSON files,
or the rows of another node (the cached values of a spreadsheet read by `excel-csv.read`, an API result), and gets
back tables, single rows or nested JSON built by the SQL. The SQL can live in `.sql` files of the project, so the
definition of a metric is a file a reviewer reads, not code.

Each call gets a fresh in-memory database that may read only the allowed directories and never writes a file.

## Features
- **`query`** (workflow nodes only):
  - `tables`: a name per source. A file path (a glob such as `data/sales-*.parquet` reads several), `{path, ...}`
    with options, or `{rows}`: rows of an earlier node, as objects or as arrays (columns `column_1`, `column_2`, ...).
    A `row_number` column (the 1-based position of each row) is added to rows, which is the sheet row of
    `excel-csv.read` with `header_row: 0`. Rows that are single values (texts such as the JSON results of
    earlier nodes) are a table with one column `value` (`value::JSON->>'store'`).
  - `format: files`: the files a path or glob names, not their content (columns `path` and `name`), for
    example to pick last month's deck of a folder.
  - `hash_columns` and `drop_columns` per table: columns with personal data (email, phone, order id) are seen by the
    SQL only as a one-way MD5 hash (still countable and joinable) or not at all.
  - `keep_columns` per table: an allowlist. Only the columns it names reach the SQL (hashed when also in
    `hash_columns`); list the columns the queries use for a Parquet export or any file with many columns, so personal
    data in the others is never read into a query.
  - `optional: true` with `columns`: a monthly export that is not there yet becomes an empty table instead of an error.
  - `sql` or `file` (a `.sql` file): optional CREATE statements (macros, views, tables in memory), then one SELECT.
    Values go in `params` and the SQL reads them as `$name`.
  - `queries`: named SQL texts run in order. Each result is `data.results.<name>` and a table later queries read.
  - Results: `rows`, `row` (the first row), `value` (its first column), `columns`, `row_count`, `truncated`.
- The full reference is in [OPERATIONS.md](OPERATIONS.md).

## Prerequisites
- Node.js 20 or newer.
- `npm install` in this directory (`@duckdb/node-api` 1.5.6-r.2, prebuilt DuckDB binaries for Linux, macOS and Windows).
- graphrt 0.8.0 or newer (it sends a node its workflow folder, used for the default directory).

## Installation
```bash
cd duckdb && npm install && cd ..
graphrt plugin install ./duckdb
```

## Configuration
| Variable | Default | Meaning |
|----------|---------|---------|
| `DUCKDB_ALLOWED_DIRS` | (the project folder) | Comma-separated directories (absolute or `~/...`) files may be read from, subdirectories included. Unset, a workflow node reads below its project folder: the nearest folder with a `graphrt.yaml` at or above the workflow file, else the workflow's folder. Relative paths start at the first allowed directory |
| `DUCKDB_MAX_MEMORY_MB` | `2048` | Memory limit of the database (64 to 65536) |
| `DUCKDB_THREADS` | `4` | Threads of the database (1 to 64) |
| `DUCKDB_TIMEOUT_MS` | `300000` | A call is stopped after this long (1000 to 590000) |
| `DUCKDB_MAX_RESULT_BYTES` | 8 MiB | Most JSON bytes of all results of a call (1 KiB to 15 MiB) |

The plugin asks graphrt for no network access and no secrets.

## Quick Start
```bash
cd duckdb && npm install && cd ..
graphrt run duckdb/example.yaml --plugins . -i month=2026-10
```

## Usage
A spreadsheet read with `excel-csv`, joined with a CSV export, the SQL in project files:

```yaml
- id: targets
  type: excel-csv.read
  input: data/targets.xlsx
  sheet: Targets
  header_row: 0                      # columns column_1 (A), column_2 (B), ...
- id: report
  type: duckdb.query
  tables:
    targets: { rows: "{{#targets.data.rows#}}" }
    orders: { path: data/orders.csv, hash_columns: [customer_email, order_id] }
    refunds: { path: data/refunds.csv, optional: true, columns: [store, amount] }
  params: { month: "{{#start.month#}}" }
  queries:
    - { name: revenue, file: metrics/revenue.sql }     # SELECT store, sum(amount) AS revenue ... WHERE month = $month
    - { name: vs_target, file: metrics/vs_target.sql } # reads the table `revenue` and `targets`
  sql: "SELECT {'stores': list(s), 'top': first(s.store ORDER BY s.revenue DESC)} AS facts FROM vs_target s"
```

`{{#report.data.results.revenue.rows#}}` is the revenue table, `{{#report.data.value#}}` the facts object.

**Values in results:**
- Numbers stay numbers, DECIMAL included. Integers beyond 2^53 become strings.
- Dates and times are ISO texts, lists arrays, structs objects, and JSON values (`to_json`, `json_object`) JSON.
- In rows passed as `{rows}`, a column whose values are all numbers is DOUBLE, all booleans BOOLEAN, anything else
  text. A number in a text column keeps its shortest exact form, so `TRY_CAST(x AS DOUBLE)` gives it back exactly.

## Safety
- **Read only, allowed directories only:** the database is set to `allowed_directories` (the allowed directories and
  its own temporary folder) with `enable_external_access = false`, and its configuration is locked, so the SQL cannot
  read another file or change that. Table paths are also checked first (realpath, symlinks resolved) so a file outside
  gets a clear `not_found`.
- **No writes:** a SQL text may hold only CREATE statements (macros, views, tables in memory) followed by one SELECT.
  COPY, ATTACH, INSERT, SET, PRAGMA, INSTALL and LOAD are refused. Extensions are never installed or loaded.
- **Personal data:** `hash_columns` replaces a column by its MD5 before the SQL sees it, `drop_columns` removes it,
  `keep_columns` keeps only the columns it lists.
  Check what leaves a node with `text-check` (`detect: email`, `detect: phone`) before a model sees it.
- **Workflow nodes only:** the operation is not an agent tool. The project folder default applies to nodes only.
- **Caps:** `max_rows` per result (default 1000, at most 100000), `DUCKDB_MAX_RESULT_BYTES` for a call,
  `DUCKDB_TIMEOUT_MS` (the query is interrupted) and `DUCKDB_MAX_MEMORY_MB`.

## Errors
| Kind | When |
|------|------|
| `invalid_input` | Bad configuration, SQL that does not parse or bind, a `$name` without a value |
| `permission_denied` | A statement other than CREATE then SELECT, or SQL that reads outside the allowed directories |
| `not_found` | A table file (or a `.sql` file) is missing or outside the allowed directories |
| `setup_required` | No allowed directory: DUCKDB_ALLOWED_DIRS unset and the host sent no workflow folder |
| `timeout` | The call ran longer than DUCKDB_TIMEOUT_MS |
| `cancelled` | The run was cancelled |

## Changelog
All notable changes to this plugin. Versions match the `duckdb-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [1.1.0] - Unreleased

#### Added
- `keep_columns` per table (file or rows): an allowlist of the columns the SQL may read. A column of the file that is
  not listed is never read into a query, so a wide export (a Parquet file with customer columns) is read for what the
  report needs and nothing else. A column in both `keep_columns` and `drop_columns`, or hashed and not kept, is
  refused. No `min_graphrt_version` change: it is an ordinary config field.

### [1.0.0] - Unreleased

#### Changed
- First production release (stable). Audited (sandbox, file access, flag and parameter validation); `npm audit` clean.

### [0.1.1] - Unreleased

#### Fixed
- Release tarballs now carry the native binding of each platform. There is one tarball per platform (linux-x64,
  linux-arm64, darwin-arm64, darwin-x64, win32-x64), so the plugin needs Graphrt 0.10.0 or newer to install from
  the catalog. The 0.1.0 tarball shipped without the DuckDB binding and failed with "Cannot find module".

### [0.1.0] - Unreleased

#### Added
- First release: `query` with file and row tables, named queries, `$name` parameters, hashed and dropped columns,
  optional files, nested JSON results, rows of single values, file listings (`format: files`).

## License
Apache-2.0
