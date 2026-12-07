/**
 * accurate plugin definition: ACCURATE Online (https://accurate.id/api-integration/), the accounting software of CPS
 * used by many Indonesian businesses: invoices, orders, receipts, customers, vendors, items and accounts. Built with the
 * declarative REST layer (docs/declarative-plugins.md); the API description is the published OpenAPI document at
 * https://account.accurate.id/open-api/json.do.
 *
 * Auth is an OAuth access token (15 days). A database must be opened to get a session and the server host
 * (lib/session.mjs does it on the first call). ACCURATE_HOST holds that host (`open_database` shows it, and a wrong
 * value is refused with the right one in the message). The API Token method (request signing) is not supported.
 *
 * Agent policy: reads are tools. Saving a customer or a sales invoice changes the books and needs
 * ACCURATE_TOOL_ALLOW_WRITE=1 for agents. Deleting, payments received and approvals are not offered.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { PluginError } from "./lib/shared/graphrt-plugin.mjs";
import { createBearerAuthorize } from "./lib/oauth-bearer.mjs";
import { ACCOUNT_HOST, getSession, normalizeHost } from "./lib/session.mjs";

const WRITE_OPT_IN = "optIn:ACCURATE_TOOL_ALLOW_WRITE";

const bearer = createBearerAuthorize({
  accessTokenEnv: "ACCURATE_ACCESS_TOKEN",
  tokenUrl: `${ACCOUNT_HOST}/oauth/token`,
  clientIdEnv: "ACCURATE_CLIENT_ID",
  clientSecretEnv: "ACCURATE_CLIENT_SECRET",
  refreshTokenEnv: "ACCURATE_REFRESH_TOKEN",
});

/** Bearer token for every call, plus the database session for calls to the database host. */
async function authorize(request) {
  const secrets = await bearer(request);
  if (new URL(request.url).origin === ACCOUNT_HOST) return secrets;
  if (!normalizeHost(request.environment?.ACCURATE_HOST)) throw new PluginError(HOST_HINT, { kind: "invalid_input" });
  const token = request.headers.authorization.slice("Bearer ".length);
  const databaseId = (request.environment?.ACCURATE_DATABASE_ID ?? "").trim();
  if (!/^\d{1,12}$/.test(databaseId)) throw new PluginError("Set ACCURATE_DATABASE_ID to the id of the database (run list_databases to see the ids)", { kind: "auth_error" });
  const { session, host } = await getSession({ token, databaseId, fetchImpl: (...fetchArguments) => globalThis.fetch(...fetchArguments) });
  if (host !== new URL(request.url).origin) throw new PluginError(`Set ACCURATE_HOST to ${host}: that is the server of database ${databaseId}`, { kind: "invalid_input" });
  request.headers["x-session-id"] = session;
  return [...secrets, session];
}

const HOST_HINT = "Set ACCURATE_HOST to the server of your database, e.g. https://public.accurate.id (open_database shows it; it must be an https accurate.id address)";
const UNSET_HOST = "https://host-not-set.accurate.id";

/**
 * The database host with the `/accurate` prefix. Without a valid ACCURATE_HOST a placeholder is returned, and the
 * auth hook refuses the call with HOST_HINT, so list_databases and open_database still work before a host is known.
 */
export function resolveBaseUrl(environment) {
  return `${normalizeHost(environment.ACCURATE_HOST) ?? UNSET_HOST}/accurate`;
}

const OPERATORS = ["BETWEEN", "EQUAL", "NOT_EQUAL", "GREATER_EQUAL_THAN", "GREATER_THAN", "LESS_EQUAL_THAN", "LESS_THAN"];
const listPage = { dataPath: "d", pagePagination: { pageParam: "sp.page", sizeParam: "sp.pageSize", firstPage: 1, totalPagesPath: "sp.pageCount" }, maxLimit: 100, defaultLimit: 20 };
const common = {
  fields: { in: "query", type: "string", description: "Fields to return, comma separated, e.g. id,number,transDate,totalAmount (see get_* for the field names)" },
  sort: { in: "query", type: "string", wireName: "sp.sort", description: "Sort, e.g. transDate|desc;number|asc" },
};
const dateFilter = (field, label) => ({
  [`${field}_op`]: { in: "query", type: "string", enum: OPERATORS, wireName: `filter.${field}.op`, description: `How to compare the ${label}: BETWEEN (give both dates), EQUAL, GREATER_EQUAL_THAN ... (give the first date)` },
  [`${field}_from`]: { in: "query", type: "string", wireName: `filter.${field}.val[0]`, description: `${label}, DD/MM/YYYY (the start with BETWEEN)` },
  [`${field}_to`]: { in: "query", type: "string", wireName: `filter.${field}.val[1]`, description: `${label} end, DD/MM/YYYY (with BETWEEN only)` },
});
const keywords = { in: "query", type: "string", wireName: "filter.keywords.val", description: "Search text, e.g. a number or a name" };
const listOperation = (name, title, description, path, params) => ({ name, title, description, path, params: { ...common, ...params }, response: listPage });
const detailOperation = (name, title, description, path) => ({
  name,
  title,
  description,
  path,
  params: {
    record_id: { in: "query", type: "integer", wireName: "id", description: "Record id (the id field of the list)" },
    number: { in: "query", type: "string", description: "Record number, e.g. the invoice number, instead of the id" },
  },
  response: { dataPath: "d" },
});

const operations = [
  { name: "list_databases", title: "Which ACCURATE databases can I use?", description: "The databases (companies) this login can open, with their ids for ACCURATE_DATABASE_ID", baseUrl: ACCOUNT_HOST, path: "/api/db-list.do", response: { dataPath: "d" } },
  {
    name: "open_database",
    title: "Open a database (shows its server)",
    description: "Open a database and show the server (host) to use as ACCURATE_HOST; the response also holds a session code, so only workflows may call it",
    baseUrl: ACCOUNT_HOST,
    path: "/api/open-db.do",
    nodeOnly: true,
    params: { database_id: { in: "query", type: "integer", required: true, wireName: "id", description: "Database id from list_databases" } },
  },
  listOperation("list_sales_invoices", "List sales invoices", "Sales invoices with customer, dates and amounts; filter unpaid or overdue ones, by date or by text", "/api/sales-invoice/list.do", {
    outstanding: { in: "query", type: "boolean", wireName: "filter.outstanding", description: "true: only invoices that are not fully paid (piutang)" },
    overdue: { in: "query", type: "boolean", wireName: "filter.overdue", description: "true: only invoices past their due date" },
    customer_id: { in: "query", type: "integer", wireName: "filter.customerId.val", description: "Only this customer (id)" },
    ...dateFilter("transDate", "Invoice date"),
    keywords,
  }),
  detailOperation("get_sales_invoice", "Get sales invoice", "One sales invoice with its lines, taxes and payments", "/api/sales-invoice/detail.do"),
  listOperation("list_sales_orders", "List sales orders", "Sales orders, filtered by date or text", "/api/sales-order/list.do", { ...dateFilter("transDate", "Order date"), keywords }),
  detailOperation("get_sales_order", "Get sales order", "One sales order with its lines", "/api/sales-order/detail.do"),
  listOperation("list_sales_receipts", "List customer payments", "Payments received from customers (sales receipts), filtered by date or text", "/api/sales-receipt/list.do", { ...dateFilter("transDate", "Payment date"), keywords }),
  listOperation("list_purchase_invoices", "List purchase invoices", "Bills from suppliers; filter unpaid ones, by date or by text", "/api/purchase-invoice/list.do", {
    outstanding: { in: "query", type: "boolean", wireName: "filter.outstanding", description: "true: only bills that are not fully paid (utang)" },
    ...dateFilter("transDate", "Bill date"),
    keywords,
  }),
  detailOperation("get_purchase_invoice", "Get purchase invoice", "One supplier bill with its lines", "/api/purchase-invoice/detail.do"),
  listOperation("list_customers", "List customers", "Customers with number, name and contact details", "/api/customer/list.do", { suspended: { in: "query", type: "boolean", wireName: "filter.suspended", description: "true: only inactive customers, false: only active" }, keywords }),
  detailOperation("get_customer", "Get customer", "One customer with addresses, terms and balance", "/api/customer/detail.do"),
  listOperation("list_vendors", "List suppliers", "Suppliers with number, name and contact details", "/api/vendor/list.do", { suspended: { in: "query", type: "boolean", wireName: "filter.suspended", description: "true: only inactive suppliers, false: only active" }, keywords }),
  detailOperation("get_vendor", "Get supplier", "One supplier with addresses and terms", "/api/vendor/detail.do"),
  listOperation("list_items", "List products and services", "Items with number, name, type, unit and prices", "/api/item/list.do", { keywords }),
  detailOperation("get_item", "Get product or service", "One item with prices and stock details", "/api/item/detail.do"),
  listOperation("list_accounts", "Chart of accounts", "The chart of accounts: number, name and type", "/api/glaccount/list.do", {
    account_type: { in: "query", type: "string", wireName: "filter.accountType.val", description: "Only this account type, e.g. ASSET, LIABILITY (see the account list)" },
    leaf_only: { in: "query", type: "boolean", wireName: "filter.leafOnly", description: "true: hide parent accounts" },
  }),
  {
    name: "create_customer",
    title: "Create customer",
    description: "Save a new customer (name, contact details, terms)",
    method: "POST",
    path: "/api/customer/save.do",
    write: "unsafe",
    toolPolicy: WRITE_OPT_IN,
    checkHint: "list_customers with keywords set to the name",
    params: {
      name: { in: "body", type: "string", required: true, minLength: 1, description: "Customer name" },
      customer_no: { in: "body", type: "string", wireName: "customerNo", description: "Customer number (automatic when left out)" },
      email: { in: "body", type: "string", description: "Email address" },
      mobile_phone: { in: "body", type: "string", wireName: "mobilePhone", description: "Mobile phone" },
      bill_street: { in: "body", type: "string", wireName: "billStreet", description: "Billing address" },
      npwp_no: { in: "body", type: "string", wireName: "npwpNo", description: "NPWP number" },
    },
    response: { dataPath: "r" },
  },
  {
    name: "create_sales_invoice",
    title: "Create sales invoice",
    description: "Save a sales invoice for a customer with item lines; it posts to the books",
    method: "POST",
    path: "/api/sales-invoice/save.do",
    write: "unsafe",
    toolPolicy: WRITE_OPT_IN,
    checkHint: "list_sales_invoices for the customer and date and look for the new number",
    params: {
      customer_no: { in: "body", type: "string", required: true, minLength: 1, wireName: "customerNo", description: "Customer number (from list_customers)" },
      trans_date: { in: "body", type: "string", wireName: "transDate", description: "Invoice date, DD/MM/YYYY (today when left out)" },
      detail_items: { in: "body", type: "array", items: { type: "object" }, required: true, maxItems: 200, wireName: "detailItem", description: 'Lines: [{"itemNo": "100027", "quantity": 2, "unitPrice": 150000}]' },
      description: { in: "body", type: "string", description: "Note on the invoice" },
      po_number: { in: "body", type: "string", wireName: "poNumber", description: "Customer's purchase order number" },
      number: { in: "body", type: "string", description: "Invoice number (automatic when left out)" },
    },
    response: { dataPath: "r" },
  },
];

export const restDefinition = defineRestPlugin({
  name: "accurate",
  version: "1.0.0-beta.1",
  description: "ACCURATE Online accounting (Indonesia): sales and purchase invoices, orders, customer payments, customers, suppliers, items and chart of accounts; saving customers and sales invoices needs an opt-in for agents",
  apiName: "ACCURATE Online API",
  baseUrl: resolveBaseUrl,
  allowedHostSuffix: ".accurate.id",
  extraEnv: ["ACCURATE_HOST", "ACCURATE_DATABASE_ID", "ACCURATE_ACCESS_TOKEN", "ACCURATE_CLIENT_ID", "ACCURATE_CLIENT_SECRET", "ACCURATE_REFRESH_TOKEN", "ACCURATE_TOOL_ALLOW_WRITE"],
  auth: { type: "custom", authorize },
  defaultHeaders: { accept: "application/json" },
  // ACCURATE answers {"s": true|false, "d": ...}; with s false, d holds the messages ("d": ["..."]).
  errors: { okPath: "s", okValue: true, messagePath: ["d.0", "error_description", "message"] },
  apiRequest: { examplePath: "/api/customer/list.do" },
  limits: { timeout_ms: 60000, max_concurrency: 4 },
  operations,
});

const writeOperations = operations.filter((operation) => operation.toolPolicy).map((operation) => operation.name);
const readOperations = operations.filter((operation) => !operation.toolPolicy && !operation.nodeOnly).map((operation) => operation.name);
export const pluginDefinition = withToolEffects(restDefinition, { read: [...readOperations, "api_request"], write: writeOperations });
