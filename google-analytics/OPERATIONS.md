# google-analytics operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `google-analytics.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `run_report` | Report on website or app traffic, e.g. visitors, sessions or purchases by country, page or day, over a date range, with filters, sorting and totals | **property_id**, dimensions, **metrics**, dimension_filter, metric_filter, date_ranges, limit, offset, metric_aggregations, order_bys, currency_code, cohort_spec, keep_empty_rows, return_property_quota, comparisons |
| `run_realtime_report` | Who is on the site or app right now: activity of the last 30 minutes (60 for Analytics 360), e.g. activeUsers by country | **property_id**, dimensions, **metrics**, dimension_filter, metric_filter, limit, metric_aggregations, order_bys, return_property_quota, minute_ranges |
| `run_pivot_report` | Cross-table report that spreads a dimension across columns, e.g. sessions by country (rows) and device (columns) | **property_id**, dimensions, metrics, dimension_filter, metric_filter, date_ranges, **pivots**, currency_code, cohort_spec, keep_empty_rows, return_property_quota, comparisons |
| `batch_run_reports` | Several reports (up to 5) in one call; each item is like run_report but uses the API's field names (dateRanges, orderBys) | **property_id**, **requests** |
| `get_metadata` | List the dimensions (what you group by) and metrics (what you count) a property supports, including custom ones (property_id 0: only the common ones) | **property_id** |
| `check_compatibility` | Check which dimensions and metrics can be combined in one report before running it | **property_id**, dimensions, metrics, dimension_filter, metric_filter, compatibility_filter |
| `list_account_summaries` | Find your Google Analytics accounts and their properties (ids and names); start here to get a property_id | cursor, limit |
| `list_properties` | List the properties of one Google Analytics account | **filter**, show_deleted, cursor, limit |
| `get_property` | Show one property's name, time zone, currency, industry and service level | **property_id** |
| `list_data_streams` | List the website and app data streams of a property (measurement ids, app ids) | **property_id**, cursor, limit |
| `api_request` | Call any Google Analytics Data API endpoint that has no dedicated operation, e.g. path "/properties/<id>/metadata". Only the API's own host is allowed. | method, **path**, query, body |
