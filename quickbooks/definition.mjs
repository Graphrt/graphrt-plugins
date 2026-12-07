/**
 * quickbooks plugin definition: QuickBooks Online Accounting API v3
 * (https://developer.intuit.com/app/developer/qbo/docs/api/accounting/most-commonly-used/account) for company info,
 * the query language (read only), single records, reports, and creating invoices and customers.
 * Built with the declarative REST layer (docs/declarative-plugins.md).
 *
 * The company is part of every URL (`/v3/company/<realmId>`): QUICKBOOKS_REALM_ID, and QUICKBOOKS_ENVIRONMENT picks
 * the sandbox or production host. Auth is custom (lib/oauth-bearer.mjs): QUICKBOOKS_ACCESS_TOKEN, or the plugin renews
 * tokens itself from QUICKBOOKS_CLIENT_ID, QUICKBOOKS_CLIENT_SECRET and QUICKBOOKS_REFRESH_TOKEN.
 *
 * Agent policy: reads are tools; creating invoices or customers needs QUICKBOOKS_TOOL_ALLOW_WRITE=1. Sending an
 * invoice by email, payments, voiding and deleting are not offered. The query language only supports SELECT.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { createBearerAuthorize } from "./lib/oauth-bearer.mjs";

const MINOR_VERSION = "75";
const WRITE_OPT_IN = "optIn:QUICKBOOKS_TOOL_ALLOW_WRITE";
const HOSTS = { production: "https://quickbooks.api.intuit.com", sandbox: "https://sandbox-quickbooks.api.intuit.com" };

/** Base URL of one company: the host follows QUICKBOOKS_ENVIRONMENT, the path holds the realm (company) id. */
export function resolveBaseUrl(environment) {
  const realmId = (environment.QUICKBOOKS_REALM_ID ?? "").trim();
  if (!/^\d{4,20}$/.test(realmId)) throw new Error("Set QUICKBOOKS_REALM_ID to the company id (digits only, shown in the QuickBooks developer dashboard and in the URL after connecting)");
  const mode = (environment.QUICKBOOKS_ENVIRONMENT ?? "production").trim().toLowerCase();
  if (!Object.hasOwn(HOSTS, mode)) throw new Error("QUICKBOOKS_ENVIRONMENT must be production or sandbox");
  return `${HOSTS[mode]}/v3/company/${realmId}`;
}

const authorize = createBearerAuthorize({
  accessTokenEnv: "QUICKBOOKS_ACCESS_TOKEN",
  tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
  clientIdEnv: "QUICKBOOKS_CLIENT_ID",
  clientSecretEnv: "QUICKBOOKS_CLIENT_SECRET",
  refreshTokenEnv: "QUICKBOOKS_REFRESH_TOKEN",
});

const recordId = (label) => ({ in: "path", type: "string", required: true, description: `${label} id (the Id field)` });
const getRecord = (name, title, entity, label) => ({
  name,
  title,
  description: `One ${label} with all its fields`,
  path: `/${entity}/{record_id}`,
  params: { record_id: recordId(label[0].toUpperCase() + label.slice(1)) },
  response: { dataPath: entity[0].toUpperCase() + entity.slice(1) },
});
const method = { in: "query", type: "string", enum: ["Accrual", "Cash"], wireName: "accounting_method", description: "Accrual (default) or Cash basis" };
const range = {
  start_date: { in: "query", type: "string", description: "Start date, YYYY-MM-DD" },
  end_date: { in: "query", type: "string", description: "End date, YYYY-MM-DD" },
};
const summarize = { in: "query", type: "string", enum: ["Total", "Month", "Week", "Days", "Quarter", "Year", "Customers", "Vendors", "Classes", "Departments", "Employees", "ProductsAndServices"], wireName: "summarize_column_by", description: "Split the columns by this (default Total)" };
const reportOperation = (name, title, description, path, params) => ({ name, title, description, path: `/reports/${path}`, params });
const createOperation = (name, title, description, entity, paramName, example) => ({
  name,
  title,
  description,
  method: "POST",
  path: `/${entity}`,
  write: "unsafe",
  toolPolicy: WRITE_OPT_IN,
  checkHint: `query: select * from ${entity[0].toUpperCase() + entity.slice(1)} order by MetaData.CreateTime desc maxresults 5`,
  bodyMode: "raw",
  params: { [paramName]: { in: "body", type: "object", required: true, description: example } },
  response: { dataPath: entity[0].toUpperCase() + entity.slice(1) },
});

const operations = [
  { name: "get_company_info", title: "Company details", description: "Company name, country, fiscal year start and address", path: "/companyinfo/{company_id}", params: { company_id: { in: "path", type: "string", required: true, description: "The company (realm) id, the same as QUICKBOOKS_REALM_ID" } }, response: { dataPath: "CompanyInfo" } },
  {
    name: "query",
    title: "Search records (QuickBooks query)",
    description: "Run a read-only QuickBooks query such as: select * from Invoice where Balance > '0' order by TxnDate desc maxresults 50 (page with startposition and maxresults inside the query)",
    path: "/query",
    params: { query: { in: "query", type: "string", required: true, minLength: 7, description: "A SELECT statement in the QuickBooks query language, e.g. select * from Customer where DisplayName like 'PT%'" } },
    response: { dataPath: "QueryResponse" },
  },
  getRecord("get_invoice", "Get invoice", "invoice", "invoice"),
  getRecord("get_customer", "Get customer", "customer", "customer"),
  getRecord("get_vendor", "Get supplier", "vendor", "vendor (supplier)"),
  getRecord("get_bill", "Get bill", "bill", "bill (supplier invoice)"),
  getRecord("get_item", "Get product or service", "item", "product or service"),
  getRecord("get_account", "Get account", "account", "account of the chart of accounts"),
  reportOperation("profit_and_loss", "Profit and loss report", "Income, expenses and net income for a date range", "ProfitAndLoss", { ...range, accounting_method: method, summarize_column_by: summarize }),
  reportOperation("balance_sheet", "Balance sheet report", "Assets, liabilities and equity as of the end date", "BalanceSheet", { ...range, accounting_method: method, summarize_column_by: summarize }),
  reportOperation("cash_flow", "Cash flow report", "Cash in and out by activity for a date range", "CashFlow", { ...range, summarize_column_by: summarize }),
  reportOperation("trial_balance", "Trial balance report", "Debit and credit balance of every account", "TrialBalance", { ...range, accounting_method: method }),
  reportOperation("aged_receivables", "Who owes me, by age", "Unpaid invoices grouped by how overdue they are, per customer", "AgedReceivables", {
    report_date: { in: "query", type: "string", description: "As of this date, YYYY-MM-DD" },
    aging_period: { in: "query", type: "integer", min: 1, max: 365, description: "Days in each age group (default 30)" },
    num_periods: { in: "query", type: "integer", min: 1, max: 12, description: "How many age groups (default 4)" },
    customer: { in: "query", type: "string", description: "Only this customer id" },
  }),
  createOperation("create_invoice", "Create invoice", "Create a sales invoice from a QuickBooks Invoice object (CustomerRef and Line are required); it is saved, not emailed", "invoice", "invoice", 'Invoice: {"CustomerRef": {"value": "58"}, "Line": [{"DetailType": "SalesItemLineDetail", "Amount": 300, "SalesItemLineDetail": {"ItemRef": {"value": "1"}}}]}'),
  createOperation("create_customer", "Create customer", "Create a customer from a QuickBooks Customer object (DisplayName is required)", "customer", "customer", 'Customer: {"DisplayName": "PT Maju Jaya", "PrimaryEmailAddr": {"Address": "finance@example.com"}}'),
];

export const restDefinition = defineRestPlugin({
  name: "quickbooks",
  version: "1.0.0-beta.1",
  description: "QuickBooks Online accounting: company info, query, invoices, customers, suppliers, bills, items, accounts and profit and loss, balance sheet, cash flow, trial balance and aged receivables reports; creating invoices and customers needs an opt-in for agents",
  apiName: "QuickBooks Online Accounting API",
  baseUrl: resolveBaseUrl,
  allowedHostSuffix: ".intuit.com",
  extraEnv: ["QUICKBOOKS_REALM_ID", "QUICKBOOKS_ENVIRONMENT", "QUICKBOOKS_ACCESS_TOKEN", "QUICKBOOKS_CLIENT_ID", "QUICKBOOKS_CLIENT_SECRET", "QUICKBOOKS_REFRESH_TOKEN", "QUICKBOOKS_TOOL_ALLOW_WRITE"],
  auth: { type: "custom", authorize },
  // JSON, not XML: QuickBooks answers XML unless asked. A minor version pins the behaviour of the API.
  defaultHeaders: { accept: "application/json" },
  // Errors: {"Fault": {"Error": [{"Message": "...", "Detail": "...", "code": "2020"}], "type": "ValidationFault"}}
  errors: {
    messagePath: ["Fault.Error.0.Detail", "Fault.Error.0.Message", "fault.error.0.detail", "fault.error.0.message", "message"],
    codePath: "Fault.Error.0.code",
  },
  apiRequest: { examplePath: "/companyinfo/<realm id>" },
  limits: { timeout_ms: 60000, max_concurrency: 4 },
  operations: operations.map((operation) => ({ ...operation, constants: { ...operation.constants, query: { minorversion: MINOR_VERSION } } })),
});

const writeOperations = operations.filter((operation) => operation.toolPolicy).map((operation) => operation.name);
const readOperations = operations.filter((operation) => !operation.toolPolicy).map((operation) => operation.name);
export const pluginDefinition = withToolEffects(restDefinition, { read: [...readOperations, "api_request"], write: writeOperations });
