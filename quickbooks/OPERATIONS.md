# quickbooks operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `quickbooks.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `get_company_info` | Company name, country, fiscal year start and address | **company_id** |
| `query` | Run a read-only QuickBooks query such as: select * from Invoice where Balance > '0' order by TxnDate desc maxresults 50 (page with startposition and maxresults inside the query) | **query** |
| `get_invoice` | One invoice with all its fields | **record_id** |
| `get_customer` | One customer with all its fields | **record_id** |
| `get_vendor` | One vendor (supplier) with all its fields | **record_id** |
| `get_bill` | One bill (supplier invoice) with all its fields | **record_id** |
| `get_item` | One product or service with all its fields | **record_id** |
| `get_account` | One account of the chart of accounts with all its fields | **record_id** |
| `profit_and_loss` | Income, expenses and net income for a date range | start_date, end_date, accounting_method, summarize_column_by |
| `balance_sheet` | Assets, liabilities and equity as of the end date | start_date, end_date, accounting_method, summarize_column_by |
| `cash_flow` | Cash in and out by activity for a date range | start_date, end_date, summarize_column_by |
| `trial_balance` | Debit and credit balance of every account | start_date, end_date, accounting_method |
| `aged_receivables` | Unpaid invoices grouped by how overdue they are, per customer | report_date, aging_period, num_periods, customer |
| `create_invoice` | Create a sales invoice from a QuickBooks Invoice object (CustomerRef and Line are required); it is saved, not emailed (as an agent tool only when QUICKBOOKS_TOOL_ALLOW_WRITE=1) | **invoice** |
| `create_customer` | Create a customer from a QuickBooks Customer object (DisplayName is required) (as an agent tool only when QUICKBOOKS_TOOL_ALLOW_WRITE=1) | **customer** |
| `api_request` | Call any QuickBooks Online Accounting API endpoint that has no dedicated operation, e.g. path "/companyinfo/<realm id>". Only the API's own host is allowed. | method, **path**, query, body |
