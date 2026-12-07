# accurate operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `accurate.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `list_databases` | The databases (companies) this login can open, with their ids for ACCURATE_DATABASE_ID |  |
| `open_database` | Open a database and show the server (host) to use as ACCURATE_HOST; the response also holds a session code, so only workflows may call it | **database_id** |
| `list_sales_invoices` | Sales invoices with customer, dates and amounts; filter unpaid or overdue ones, by date or by text | fields, sort, outstanding, overdue, customer_id, transDate_op, transDate_from, transDate_to, keywords, cursor, limit |
| `get_sales_invoice` | One sales invoice with its lines, taxes and payments | record_id, number |
| `list_sales_orders` | Sales orders, filtered by date or text | fields, sort, transDate_op, transDate_from, transDate_to, keywords, cursor, limit |
| `get_sales_order` | One sales order with its lines | record_id, number |
| `list_sales_receipts` | Payments received from customers (sales receipts), filtered by date or text | fields, sort, transDate_op, transDate_from, transDate_to, keywords, cursor, limit |
| `list_purchase_invoices` | Bills from suppliers; filter unpaid ones, by date or by text | fields, sort, outstanding, transDate_op, transDate_from, transDate_to, keywords, cursor, limit |
| `get_purchase_invoice` | One supplier bill with its lines | record_id, number |
| `list_customers` | Customers with number, name and contact details | fields, sort, suspended, keywords, cursor, limit |
| `get_customer` | One customer with addresses, terms and balance | record_id, number |
| `list_vendors` | Suppliers with number, name and contact details | fields, sort, suspended, keywords, cursor, limit |
| `get_vendor` | One supplier with addresses and terms | record_id, number |
| `list_items` | Items with number, name, type, unit and prices | fields, sort, keywords, cursor, limit |
| `get_item` | One item with prices and stock details | record_id, number |
| `list_accounts` | The chart of accounts: number, name and type | fields, sort, account_type, leaf_only, cursor, limit |
| `create_customer` | Save a new customer (name, contact details, terms) (as an agent tool only when ACCURATE_TOOL_ALLOW_WRITE=1) | **name**, customer_no, email, mobile_phone, bill_street, npwp_no |
| `create_sales_invoice` | Save a sales invoice for a customer with item lines; it posts to the books (as an agent tool only when ACCURATE_TOOL_ALLOW_WRITE=1) | **customer_no**, trans_date, **detail_items**, description, po_number, number |
| `api_request` | Call any ACCURATE Online API endpoint that has no dedicated operation, e.g. path "/api/customer/list.do". Only the API's own host is allowed. | method, **path**, query, body |
