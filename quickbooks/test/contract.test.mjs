import assert from "node:assert/strict";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { pluginDefinition } from "../definition.mjs";

// Fixtures follow the sample requests and responses in Intuit's QuickBooks Online Accounting API reference.
const REALM = "9341453106410234";
const API = `https://quickbooks.api.intuit.com/v3/company/${REALM}`;
const TOKEN = "qbo-contract-access-token";
const ENVIRONMENT = { QUICKBOOKS_ACCESS_TOKEN: TOKEN, QUICKBOOKS_REALM_ID: REALM };
const minor = { minorversion: "75" };
const get = (path, query = {}) => ({ method: "GET", url: `${API}${path}`, query: { ...query, ...minor } });
const invoice = { Id: "130", DocNumber: "1037", TotalAmt: 362.07, Balance: 362.07, CustomerRef: { value: "24", name: "Sonnenschein Family Store" } };
const report = { Header: { ReportName: "ProfitAndLoss", Currency: "USD" }, Columns: { Column: [] }, Rows: { Row: [] } };

describeRestPluginContract(pluginDefinition, {
  environment: ENVIRONMENT,
  checkAuth: (call) => {
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers.accept, "application/json");
  },
  operations: {
    get_company_info: { args: { company_id: REALM }, request: get(`/companyinfo/${REALM}`), response: { body: { CompanyInfo: { CompanyName: "Sandbox Company_US_1", Country: "US" }, time: "2026-12-07T10:00:00.000-08:00" } }, expect: { data: { CompanyName: "Sandbox Company_US_1", Country: "US" } } },
    query: {
      args: { query: "select * from Invoice where Balance > '0' maxresults 5" },
      request: get("/query", { query: "select * from Invoice where Balance > '0' maxresults 5" }),
      response: { body: { QueryResponse: { Invoice: [invoice], startPosition: 1, maxResults: 1 }, time: "2026-12-07T10:00:00.000-08:00" } },
      expect: { data: { Invoice: [invoice], startPosition: 1, maxResults: 1 } },
    },
    get_invoice: { args: { record_id: "130" }, request: get("/invoice/130"), response: { body: { Invoice: invoice } }, expect: { data: invoice } },
    get_customer: { args: { record_id: "24" }, request: get("/customer/24"), response: { body: { Customer: { Id: "24", DisplayName: "Sonnenschein Family Store" } } }, expect: { data: { Id: "24", DisplayName: "Sonnenschein Family Store" } } },
    get_vendor: { args: { record_id: "56" }, request: get("/vendor/56"), response: { body: { Vendor: { Id: "56", DisplayName: "Bob's Burger Joint" } } }, expect: { data: { Id: "56", DisplayName: "Bob's Burger Joint" } } },
    get_bill: { args: { record_id: "25" }, request: get("/bill/25"), response: { body: { Bill: { Id: "25", TotalAmt: 200 } } }, expect: { data: { Id: "25", TotalAmt: 200 } } },
    get_item: { args: { record_id: "1" }, request: get("/item/1"), response: { body: { Item: { Id: "1", Name: "Hours" } } }, expect: { data: { Id: "1", Name: "Hours" } } },
    get_account: { args: { record_id: "7" }, request: get("/account/7"), response: { body: { Account: { Id: "7", Name: "Checking" } } }, expect: { data: { Id: "7", Name: "Checking" } } },
    profit_and_loss: { args: { start_date: "2026-01-01", end_date: "2026-12-31", accounting_method: "Cash", summarize_column_by: "Month" }, request: get("/reports/ProfitAndLoss", { start_date: "2026-01-01", end_date: "2026-12-31", accounting_method: "Cash", summarize_column_by: "Month" }), response: { body: report }, expect: { data: report } },
    balance_sheet: { args: { end_date: "2026-12-31" }, request: get("/reports/BalanceSheet", { end_date: "2026-12-31" }), response: { body: report }, expect: { data: report } },
    cash_flow: { args: { start_date: "2026-01-01", end_date: "2026-03-31" }, request: get("/reports/CashFlow", { start_date: "2026-01-01", end_date: "2026-03-31" }), response: { body: report }, expect: { data: report } },
    trial_balance: { args: { end_date: "2026-12-31" }, request: get("/reports/TrialBalance", { end_date: "2026-12-31" }), response: { body: report }, expect: { data: report } },
    aged_receivables: { args: { report_date: "2026-12-31", aging_period: 30, num_periods: 4 }, request: get("/reports/AgedReceivables", { report_date: "2026-12-31", aging_period: "30", num_periods: "4" }), response: { body: report }, expect: { data: report } },
    create_invoice: {
      args: { invoice: { CustomerRef: { value: "24" }, Line: [{ DetailType: "SalesItemLineDetail", Amount: 300, SalesItemLineDetail: { ItemRef: { value: "1" } } }] } },
      request: { method: "POST", url: `${API}/invoice`, query: minor, json: { CustomerRef: { value: "24" }, Line: [{ DetailType: "SalesItemLineDetail", Amount: 300, SalesItemLineDetail: { ItemRef: { value: "1" } } }] } },
    },
    create_customer: {
      args: { customer: { DisplayName: "PT Maju Jaya" } },
      request: { method: "POST", url: `${API}/customer`, query: minor, json: { DisplayName: "PT Maju Jaya" } },
    },
  },
});
