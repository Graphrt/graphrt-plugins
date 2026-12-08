/**
 * xero plugin definition: the Xero Accounting API 2.0 (https://developer.xero.com/documentation/api/accounting/overview)
 * for invoices, contacts, accounts, payments, bank transactions, items and the main reports of one organisation.
 * Built with the declarative REST layer (docs/declarative-plugins.md).
 *
 * Auth is custom (lib/oauth-bearer.mjs): an access token from XERO_ACCESS_TOKEN, or the plugin gets its own tokens from
 * XERO_CLIENT_ID and XERO_CLIENT_SECRET (a Custom Connection, `client_credentials`) or with XERO_REFRESH_TOKEN (the
 * `refresh_token` grant). Every Accounting call needs `xero-tenant-id`, taken from XERO_TENANT_ID.
 *
 * Agent policy: nothing here sends an email, takes a payment or deletes. Writes (create invoices, create contacts)
 * need XERO_TOOL_ALLOW_WRITE=1 for agents; payments, sending and voiding are not offered.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { PluginError } from "./lib/shared/graphrt-plugin.mjs";
import { createBearerAuthorize } from "./lib/oauth-bearer.mjs";

const IDENTITY_HOST = "https://api.xero.com";
const TENANT_ENV = "XERO_TENANT_ID";
const WRITE_OPT_IN = "optIn:XERO_TOOL_ALLOW_WRITE";
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

/** Accounting calls need the tenant (organisation) id; /connections does not. */
function setTenantHeader({ url, headers, environment }) {
  if (!new URL(url).pathname.startsWith("/api.xro/")) return;
  const tenantId = typeof environment?.[TENANT_ENV] === "string" ? environment[TENANT_ENV].trim() : "";
  if (!new RegExp(`^${UUID}$`).test(tenantId)) {
    throw new PluginError(`Set ${TENANT_ENV} to the id of the Xero organisation (run list_connections to see the ids)`, { kind: "auth_error" });
  }
  headers["xero-tenant-id"] = tenantId;
}

const authorize = createBearerAuthorize({
  accessTokenEnv: "XERO_ACCESS_TOKEN",
  tokenUrl: "https://identity.xero.com/connect/token",
  clientIdEnv: "XERO_CLIENT_ID",
  clientSecretEnv: "XERO_CLIENT_SECRET",
  refreshTokenEnv: undefined,
  beforeSend: setTenantHeader,
});

const modifiedSince = { in: "header", type: "string", wireName: "If-Modified-Since", description: "Only records created or changed since this time, e.g. 2026-12-01T00:00:00" };
const where = { in: "query", type: "string", description: 'Xero filter, e.g. Status=="AUTHORISED" AND Total>1000000 (see Xero "where" filter docs)' };
const order = { in: "query", type: "string", description: "Sort, e.g. Date DESC" };
const pagedList = (dataPath, maxLimit = 1000) => ({ dataPath, pagePagination: { pageParam: "page", sizeParam: "pageSize", firstPage: 1, totalPagesPath: "pagination.pageCount" }, maxLimit, defaultLimit: 100 });
const reportDates = {
  from_date: { in: "query", type: "string", wireName: "fromDate", description: "Start date, YYYY-MM-DD" },
  to_date: { in: "query", type: "string", wireName: "toDate", description: "End date, YYYY-MM-DD" },
};
const unsafeWrite = { write: "unsafe", toolPolicy: WRITE_OPT_IN, idempotencyKeyHeader: "Idempotency-Key" };

const operations = [
  {
    name: "list_connections",
    title: "Which Xero organisations can I use?",
    description: "The organisations (tenants) this login is connected to, with their ids for XERO_TENANT_ID",
    baseUrl: IDENTITY_HOST,
    path: "/connections",
  },
  { name: "get_organisation", title: "Organisation details", description: "Name, country, base currency, financial year end and tax settings of the organisation", path: "/Organisation", response: { dataPath: "Organisations" } },
  {
    name: "list_invoices",
    title: "List invoices and bills",
    description: "Sales invoices (ACCREC) and purchase bills (ACCPAY) with status, amounts due and payments, 100 per page by default",
    path: "/Invoices",
    params: {
      statuses: { in: "query", type: "array", items: { type: "string" }, wireName: "Statuses", description: "DRAFT, SUBMITTED, AUTHORISED, PAID, VOIDED" },
      contact_ids: { in: "query", type: "array", items: { type: "string" }, wireName: "ContactIDs", description: "Only invoices of these contacts" },
      invoice_numbers: { in: "query", type: "array", items: { type: "string" }, wireName: "InvoiceNumbers", description: "Only these invoice numbers, e.g. INV-0001" },
      ids: { in: "query", type: "array", items: { type: "string" }, wireName: "IDs", description: "Only these invoice ids" },
      search_term: { in: "query", type: "string", wireName: "searchTerm", description: "Text in the invoice number or reference" },
      summary_only: { in: "query", type: "boolean", wireName: "summaryOnly", description: "Smaller answer without line items" },
      where,
      order,
      modified_since: modifiedSince,
    },
    response: pagedList("Invoices"),
  },
  {
    name: "get_invoice",
    title: "Get invoice",
    description: "One invoice or bill with its line items, taxes and payments",
    path: "/Invoices/{invoice_id}",
    params: { invoice_id: { in: "path", type: "string", required: true, description: "InvoiceID (a UUID)" } },
    response: { dataPath: "Invoices" },
  },
  {
    name: "list_contacts",
    title: "List contacts",
    description: "Customers and suppliers with balances and contact details, 100 per page by default",
    path: "/Contacts",
    params: {
      ids: { in: "query", type: "array", items: { type: "string" }, wireName: "IDs", description: "Only these contact ids" },
      search_term: { in: "query", type: "string", wireName: "searchTerm", description: "Text in the name, email or account number" },
      summary_only: { in: "query", type: "boolean", wireName: "summaryOnly", description: "Smaller answer" },
      where,
      order,
      modified_since: modifiedSince,
    },
    response: pagedList("Contacts"),
  },
  {
    name: "get_contact",
    title: "Get contact",
    description: "One customer or supplier",
    path: "/Contacts/{contact_id}",
    params: { contact_id: { in: "path", type: "string", required: true, description: "ContactID (a UUID)" } },
    response: { dataPath: "Contacts" },
  },
  { name: "list_accounts", title: "Chart of accounts", description: "The chart of accounts: codes, names, types and tax types", path: "/Accounts", params: { where, order, modified_since: modifiedSince }, response: { dataPath: "Accounts" } },
  {
    name: "list_payments",
    title: "List payments",
    description: "Payments applied to invoices and bills, 100 per page by default",
    path: "/Payments",
    params: { where, order, modified_since: modifiedSince },
    response: pagedList("Payments"),
  },
  {
    name: "list_bank_transactions",
    title: "List bank transactions",
    description: "Spend and receive money transactions of the bank accounts, 100 per page by default",
    path: "/BankTransactions",
    params: { where, order, modified_since: modifiedSince },
    response: pagedList("BankTransactions"),
  },
  { name: "list_items", title: "List products and services", description: "Items you buy and sell with prices and stock", path: "/Items", params: { where, order, modified_since: modifiedSince }, response: { dataPath: "Items" } },
  {
    name: "profit_and_loss",
    title: "Profit and loss report",
    description: "Income, expenses and net profit for a date range, optionally compared over months, quarters or years",
    path: "/Reports/ProfitAndLoss",
    params: {
      ...reportDates,
      periods: { in: "query", type: "integer", min: 1, max: 12, description: "Number of periods to compare (1 to 12)" },
      timeframe: { in: "query", type: "string", enum: ["MONTH", "QUARTER", "YEAR"], description: "Size of each compared period" },
      standard_layout: { in: "query", type: "boolean", wireName: "standardLayout", description: "Use the standard layout" },
      payments_only: { in: "query", type: "boolean", wireName: "paymentsOnly", description: "Cash basis" },
    },
    response: { dataPath: "Reports" },
  },
  {
    name: "balance_sheet",
    title: "Balance sheet report",
    description: "Assets, liabilities and equity on a date, optionally compared over months, quarters or years",
    path: "/Reports/BalanceSheet",
    params: {
      date: { in: "query", type: "string", description: "Report date, YYYY-MM-DD (default today)" },
      periods: { in: "query", type: "integer", min: 1, max: 12, description: "Number of periods to compare (1 to 12)" },
      timeframe: { in: "query", type: "string", enum: ["MONTH", "QUARTER", "YEAR"], description: "Size of each compared period" },
      standard_layout: { in: "query", type: "boolean", wireName: "standardLayout", description: "Use the standard layout" },
      payments_only: { in: "query", type: "boolean", wireName: "paymentsOnly", description: "Cash basis" },
    },
    response: { dataPath: "Reports" },
  },
  {
    name: "trial_balance",
    title: "Trial balance report",
    description: "Debit and credit balance of every account on a date",
    path: "/Reports/TrialBalance",
    params: {
      date: { in: "query", type: "string", description: "Report date, YYYY-MM-DD (default today)" },
      payments_only: { in: "query", type: "boolean", wireName: "paymentsOnly", description: "Cash basis" },
    },
    response: { dataPath: "Reports" },
  },
  {
    name: "aged_receivables",
    title: "Who owes me, by age",
    description: "Unpaid sales invoices of one customer grouped by how overdue they are",
    path: "/Reports/AgedReceivablesByContact",
    params: {
      contact_id: { in: "query", type: "string", required: true, wireName: "contactID", description: "ContactID of the customer" },
      date: { in: "query", type: "string", description: "Report date, YYYY-MM-DD" },
      from_date: reportDates.from_date,
      to_date: reportDates.to_date,
    },
    response: { dataPath: "Reports" },
  },
  {
    name: "create_invoices",
    title: "Create invoices or bills",
    description: "Create sales invoices or purchase bills from Xero invoice objects (Type, Contact, LineItems, Date, DueDate, Status ...). Use Status DRAFT to review in Xero first; nothing is emailed",
    method: "PUT",
    path: "/Invoices",
    ...unsafeWrite,
    checkHint: "list_invoices with search_term set to the Reference or InvoiceNumber you used (the call carries an Idempotency-Key, so a repeat of the same call is safe)",
    params: {
      invoices: { in: "body", type: "array", items: { type: "object" }, required: true, maxItems: 50, wireName: "Invoices", description: 'Invoices: [{"Type": "ACCREC", "Contact": {"ContactID": "..."}, "Date": "2026-12-01", "DueDate": "2026-12-31", "LineAmountTypes": "Exclusive", "Status": "DRAFT", "LineItems": [{"Description": "Consulting", "Quantity": 2, "UnitAmount": 150, "AccountCode": "200"}]}]' },
      summarize_errors: { in: "query", type: "boolean", wireName: "summarizeErrors", default: false, description: "false: valid invoices are saved even when others fail, each with its own errors; true: all or nothing" },
    },
  },
  {
    name: "create_contacts",
    title: "Create contacts",
    description: "Create customers or suppliers from Xero contact objects (Name, EmailAddress, Phones, Addresses ...)",
    method: "PUT",
    path: "/Contacts",
    ...unsafeWrite,
    checkHint: "list_contacts with search_term set to the name you used (the call carries an Idempotency-Key, so a repeat of the same call is safe)",
    params: {
      contacts: { in: "body", type: "array", items: { type: "object" }, required: true, maxItems: 50, wireName: "Contacts", description: 'Contacts: [{"Name": "PT Maju Jaya", "EmailAddress": "finance@example.com"}]' },
    },
  },
];

export const restDefinition = defineRestPlugin({
  name: "xero",
  version: "1.0.0-beta.1",
  description: "Xero accounting: invoices and bills, contacts, chart of accounts, payments, bank transactions, items and profit and loss, balance sheet, trial balance and aged receivables reports; creating invoices and contacts needs an opt-in for agents",
  apiName: "Xero Accounting API",
  baseUrl: "https://api.xero.com/api.xro/2.0",
  extraEnv: ["XERO_ACCESS_TOKEN", TENANT_ENV, "XERO_CLIENT_ID", "XERO_CLIENT_SECRET", "XERO_TOOL_ALLOW_WRITE"],
  auth: { type: "custom", authorize },
  defaultHeaders: { accept: "application/json" },
  // Validation errors: {ErrorNumber, Type: "ValidationException", Message, Elements: [...]}; auth errors: {Title, Status, Detail}.
  errors: { messagePath: ["Message", "Detail", "Title", "message"], codePath: "Type", kindByCode: { ValidationException: "invalid_input", PostDataInvalidException: "invalid_input", UnauthorizedException: "auth_error" } },
  apiRequest: { examplePath: "/Organisation" },
  limits: { timeout_ms: 60000, max_concurrency: 4 },
  operations,
});

const writeOperations = operations.filter((operation) => operation.toolPolicy).map((operation) => operation.name);
const readOperations = operations.filter((operation) => !operation.toolPolicy).map((operation) => operation.name);
// Declared for the plugin sandbox besides the API host: identity.xero.com (a token endpoint or the live API that the plugin also calls).
export const pluginDefinition = withToolEffects({ ...restDefinition, sandboxDomains: ["identity.xero.com"] }, { read: [...readOperations, "api_request"], write: writeOperations });
