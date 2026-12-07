# forecast operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `forecast.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `forecast_series` | Predict the next months (or weeks, days) of sales, orders or visits from past numbers: picks the best of four simple methods by testing them on your own history, and gives a likely range and how accurate it was | **values**, periods_ahead, method, season_length, non_negative, decimals |
