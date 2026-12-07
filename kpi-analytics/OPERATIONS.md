# kpi-analytics operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `kpi-analytics.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `compare_periods` | Compare this month (or week, or year) with last month or the same month last year: the change, the percentage and whether it is better or worse | **current**, **previous**, higher_is_better, decimals |
| `target_status` | Actual against target (0 or more) as a percentage with a green, amber or red light, and optionally whether you are ahead of pace part-way through the period | **actual**, **target**, higher_is_better, green_at_percent, amber_at_percent, elapsed_percent, decimals |
| `summarize_series` | Total, average, middle value, lowest, highest, spread and the change between each period for a list of numbers such as daily or monthly sales | **values**, decimals |
| `find_anomalies` | Spot numbers that stand out from the rest, such as a sudden drop in daily sales or a spike in refunds, and say whether each is unusually high or low | **values**, method, threshold |
| `abc_analysis` | Rank products, customers or costs by value and label them A (the few that make most of the money), B or C (the long tail) | **items**, a_percent, b_percent, decimals |
