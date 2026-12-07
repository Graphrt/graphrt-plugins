import assert from "node:assert/strict";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { pluginDefinition } from "../definition.mjs";

// Fixtures follow the examples in Xero's published OpenAPI description (XeroAPI/Xero-OpenAPI, xero_accounting.yaml).
const API = "https://api.xero.com/api.xro/2.0";
const TENANT = "11111111-2222-3333-4444-555555555555";
const TOKEN = "xero-contract-access-token";
const ENVIRONMENT = { XERO_ACCESS_TOKEN: TOKEN, XERO_TENANT_ID: TENANT };
const page = (key, items) => ({ body: { Id: "900c500b-e83c-4ce2-902a-b8ba04751748", Status: "OK", pagination: { page: 1, pageSize: 100, pageCount: 2, itemCount: 150 }, [key]: items } });
const invoice = { Type: "ACCREC", InvoiceID: "d4956132-ed94-4dd7-9eaa-aa22dfdf06f2", InvoiceNumber: "INV-0001", Status: "PAID", Total: 46.0, AmountDue: 0.0 };
const contact = { ContactID: "a3675fc4-f8dd-4f03-ba5b-f1870566bcd7", Name: "Barney Rubble-83203" };
const report = { Reports: [{ ReportID: "ProfitAndLoss", ReportName: "Profit and Loss", Rows: [] }] };
const withoutBody = { method: "GET", query: "absent" };

describeRestPluginContract(pluginDefinition, {
  environment: ENVIRONMENT,
  checkAuth: (call) => {
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    if (call.path.startsWith("/api.xro/")) assert.equal(call.headers["xero-tenant-id"], TENANT);
    else assert.equal(call.headers["xero-tenant-id"], undefined);
  },
  operations: {
    list_connections: {
      args: {},
      request: { ...withoutBody, url: "https://api.xero.com/connections" },
      response: { body: [{ id: "e1eede29-f875-4a5d-8470-17f6a29a88b1", tenantId: TENANT, tenantType: "ORGANISATION", tenantName: "Maple Florists" }] },
      expect: { data: [{ id: "e1eede29-f875-4a5d-8470-17f6a29a88b1", tenantId: TENANT, tenantType: "ORGANISATION", tenantName: "Maple Florists" }] },
    },
    get_organisation: { args: {}, request: { ...withoutBody, url: `${API}/Organisation` }, response: { body: { Organisations: [{ Name: "Maple Florists", BaseCurrency: "NZD" }] } }, expect: { data: [{ Name: "Maple Florists", BaseCurrency: "NZD" }] } },
    list_invoices: {
      args: { statuses: ["DRAFT", "AUTHORISED"], contact_ids: [contact.ContactID], search_term: "Fish", where: 'Total>40', order: "InvoiceNumber ASC", summary_only: true, limit: 50, cursor: "2" },
      request: { method: "GET", url: `${API}/Invoices`, query: { Statuses: "DRAFT,AUTHORISED", ContactIDs: contact.ContactID, searchTerm: "Fish", where: "Total>40", order: "InvoiceNumber ASC", summaryOnly: "true", pageSize: "50", page: "2" } },
      response: page("Invoices", [invoice]),
      expect: { data: [invoice] },
    },
    get_invoice: { args: { invoice_id: invoice.InvoiceID }, request: { ...withoutBody, url: `${API}/Invoices/${invoice.InvoiceID}` }, response: { body: { Invoices: [invoice] } }, expect: { data: [invoice] } },
    list_contacts: {
      args: { search_term: "Barney", ids: [contact.ContactID] },
      request: { method: "GET", url: `${API}/Contacts`, query: { searchTerm: "Barney", IDs: contact.ContactID, pageSize: "100" } },
      response: page("Contacts", [contact]),
      expect: { data: [contact] },
    },
    get_contact: { args: { contact_id: contact.ContactID }, request: { ...withoutBody, url: `${API}/Contacts/${contact.ContactID}` }, response: { body: { Contacts: [contact] } }, expect: { data: [contact] } },
    list_accounts: { args: { where: 'Type=="BANK"' }, request: { method: "GET", url: `${API}/Accounts`, query: { where: 'Type=="BANK"' } }, response: { body: { Accounts: [{ Code: "090", Name: "Business Bank Account", Type: "BANK" }] } }, expect: { data: [{ Code: "090", Name: "Business Bank Account", Type: "BANK" }] } },
    list_payments: { args: {}, request: { method: "GET", url: `${API}/Payments`, query: { pageSize: "100" } }, response: page("Payments", [{ PaymentID: "99ea7f6b-c513-4066-bc27-b7c65dcd76c2", Amount: 46 }]), expect: { data: [{ PaymentID: "99ea7f6b-c513-4066-bc27-b7c65dcd76c2", Amount: 46 }] } },
    list_bank_transactions: { args: { order: "Date DESC" }, request: { method: "GET", url: `${API}/BankTransactions`, query: { order: "Date DESC", pageSize: "100" } }, response: page("BankTransactions", [{ BankTransactionID: "b1", Type: "SPEND" }]), expect: { data: [{ BankTransactionID: "b1", Type: "SPEND" }] } },
    list_items: { args: {}, request: { ...withoutBody, url: `${API}/Items` }, response: { body: { Items: [{ ItemID: "i1", Code: "SKU-1" }] } }, expect: { data: [{ ItemID: "i1", Code: "SKU-1" }] } },
    profit_and_loss: {
      args: { from_date: "2026-01-01", to_date: "2026-12-31", periods: 3, timeframe: "MONTH", payments_only: true },
      request: { method: "GET", url: `${API}/Reports/ProfitAndLoss`, query: { fromDate: "2026-01-01", toDate: "2026-12-31", periods: "3", timeframe: "MONTH", paymentsOnly: "true" } },
      response: { body: report },
      expect: { data: report.Reports },
    },
    balance_sheet: { args: { date: "2026-12-31" }, request: { method: "GET", url: `${API}/Reports/BalanceSheet`, query: { date: "2026-12-31" } }, response: { body: report }, expect: { data: report.Reports } },
    trial_balance: { args: { date: "2026-12-31" }, request: { method: "GET", url: `${API}/Reports/TrialBalance`, query: { date: "2026-12-31" } }, response: { body: report }, expect: { data: report.Reports } },
    aged_receivables: { args: { contact_id: contact.ContactID, date: "2026-12-31" }, request: { method: "GET", url: `${API}/Reports/AgedReceivablesByContact`, query: { contactID: contact.ContactID, date: "2026-12-31" } }, response: { body: report }, expect: { data: report.Reports } },
    create_invoices: {
      args: { invoices: [{ Type: "ACCREC", Contact: { ContactID: contact.ContactID }, Status: "DRAFT", LineItems: [{ Description: "Consulting", Quantity: 2, UnitAmount: 150, AccountCode: "200" }] }] },
      request: { method: "PUT", url: `${API}/Invoices`, query: { summarizeErrors: "false" }, json: { Invoices: [{ Type: "ACCREC", Contact: { ContactID: contact.ContactID }, Status: "DRAFT", LineItems: [{ Description: "Consulting", Quantity: 2, UnitAmount: 150, AccountCode: "200" }] }] } },
    },
    create_contacts: {
      args: { contacts: [{ Name: "PT Maju Jaya", EmailAddress: "finance@example.com" }] },
      request: { method: "PUT", url: `${API}/Contacts`, query: "absent", json: { Contacts: [{ Name: "PT Maju Jaya", EmailAddress: "finance@example.com" }] } },
    },
  },
});
