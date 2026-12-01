# duckdb operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `duckdb.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `query` | Runs SQL (DuckDB) over local CSV, TSV, Parquet and JSON files and over rows from earlier nodes. Named queries run in order and each result is a table for the next ones. Read only: nothing is written | tables, params, queries, sql, file, max_rows |
