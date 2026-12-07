# reconcile operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `reconcile.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `match_transactions` | Reconcile a bank statement with your invoices or ledger: pairs payments with the records that have the same amount, a close date and, when present, the invoice number in the bank description, and lists what is left over on each side | **bank**, **records**, amount_tolerance, date_window_days, ignore_sign, require_reference |
| `find_duplicates` | Find payments or entries that look like the same transaction recorded twice: same amount and description within a few days | **rows**, date_window_days |
