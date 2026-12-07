# xero operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `xero.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `list_connections` | The organisations (tenants) this login is connected to, with their ids for XERO_TENANT_ID |  |
| `get_organisation` | Name, country, base currency, financial year end and tax settings of the organisation |  |
| `list_invoices` | Sales invoices (ACCREC) and purchase bills (ACCPAY) with status, amounts due and payments, 100 per page by default | statuses, contact_ids, invoice_numbers, ids, search_term, summary_only, where, order, modified_since, cursor, limit |
| `get_invoice` | One invoice or bill with its line items, taxes and payments | **invoice_id** |
| `list_contacts` | Customers and suppliers with balances and contact details, 100 per page by default | ids, search_term, summary_only, where, order, modified_since, cursor, limit |
| `get_contact` | One customer or supplier | **contact_id** |
| `list_accounts` | The chart of accounts: codes, names, types and tax types | where, order, modified_since |
| `list_payments` | Payments applied to invoices and bills, 100 per page by default | where, order, modified_since, cursor, limit |
| `list_bank_transactions` | Spend and receive money transactions of the bank accounts, 100 per page by default | where, order, modified_since, cursor, limit |
| `list_items` | Items you buy and sell with prices and stock | where, order, modified_since |
| `profit_and_loss` | Income, expenses and net profit for a date range, optionally compared over months, quarters or years | from_date, to_date, periods, timeframe, standard_layout, payments_only |
| `balance_sheet` | Assets, liabilities and equity on a date, optionally compared over months, quarters or years | date, periods, timeframe, standard_layout, payments_only |
| `trial_balance` | Debit and credit balance of every account on a date | date, payments_only |
| `aged_receivables` | Unpaid sales invoices of one customer grouped by how overdue they are | **contact_id**, date, from_date, to_date |
| `create_invoices` | Create sales invoices or purchase bills from Xero invoice objects (Type, Contact, LineItems, Date, DueDate, Status ...). Use Status DRAFT to review in Xero first; nothing is emailed (as an agent tool only when XERO_TOOL_ALLOW_WRITE=1) | **invoices**, summarize_errors |
| `create_contacts` | Create customers or suppliers from Xero contact objects (Name, EmailAddress, Phones, Addresses ...) (as an agent tool only when XERO_TOOL_ALLOW_WRITE=1) | **contacts** |
| `api_request` | Call any Xero Accounting API endpoint that has no dedicated operation, e.g. path "/Organisation". Only the API's own host is allowed. | method, **path**, query, body |
