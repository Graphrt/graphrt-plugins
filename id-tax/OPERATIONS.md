# id-tax operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `id-tax.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `calculate_ppn` | PPN on a price: the tax base, the PPN and the total, from a price without PPN or a price that already includes it (default effective rate 11% for non-luxury goods and services) | **amount**, amount_includes_tax, rate_percent |
| `calculate_withholding` | The income tax to withhold from a payment, and the net amount the recipient gets: PPh 23 on services (2%) or on dividends, interest, royalties and prizes (15%), PPh 4(2) on rent of land and buildings (10%), PPh final for small businesses (0.5%), or your own rate | **kind**, **gross**, has_npwp, rate_percent |
| `umkm_final_tax` | The PPh final (PP 55/2022) due for one month from gross turnover, with the Rp500 million yearly tax-free turnover of an individual taxpayer counted over the year so far | **month_turnover**, turnover_before_this_month, is_individual, rate_percent |
| `invoice_totals` | Add up an invoice: line totals with discounts, subtotal, PPN, total, and optionally the tax the customer withholds and the amount they actually pay | **lines**, ppn_percent, prices_include_ppn, withholding_kind, withholding_has_npwp |
