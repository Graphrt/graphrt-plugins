import assert from "node:assert/strict";
import { after, before } from "node:test";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { clearSessionCache } from "../lib/session.mjs";
import { pluginDefinition } from "../definition.mjs";

// Fixtures follow the examples of ACCURATE's published guide (accurate.id/api-integration/api-example) and its OpenAPI
// description (account.accurate.id/open-api/json.do).
const HOST = "https://public.accurate.id";
const API = `${HOST}/accurate/api`;
const ACCOUNT = "https://account.accurate.id/api";
const TOKEN = "accurate-contract-access-token";
const SESSION = "7ff842b6-53e2-4d7b-8038-09e3f8318f1b";
const ENVIRONMENT = { ACCURATE_ACCESS_TOKEN: TOKEN, ACCURATE_HOST: HOST, ACCURATE_DATABASE_ID: "1156" };
const realFetch = globalThis.fetch;

// The session request goes through the global fetch (the auth hook has no injected one), so it is answered here.
before(() => {
  clearSessionCache();
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://account.accurate.id/api/open-db.do?id=1156");
    return new Response(JSON.stringify({ s: true, d: ["Proses Berhasil Dilakukan"], session: SESSION, host: HOST }), { headers: { "content-type": "application/json" } });
  };
});
after(() => {
  globalThis.fetch = realFetch;
  clearSessionCache();
});

const page = (rows) => ({ body: { s: true, d: rows, sp: { page: 1, pageSize: 20, pageCount: 2, rowCount: 22, start: 0, limit: null } } });
const invoice = { id: 1250, number: "SI.2026.00001", transDate: "01/12/2026", totalAmount: 1500000 };
const detail = (record) => ({ body: { s: true, d: record } });
const list = (path, query, rows) => ({ request: { method: "GET", url: `${API}${path}`, query }, response: page(rows), expect: { data: rows } });
const get = (path, args, record) => ({ args, request: { method: "GET", url: `${API}${path}`, query: Object.fromEntries(Object.entries(args).map(([key, value]) => [key === "record_id" ? "id" : key, String(value)])) }, response: detail(record), expect: { data: record } });

describeRestPluginContract(pluginDefinition, {
  environment: ENVIRONMENT,
  checkAuth: (call) => {
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    if (call.url.startsWith("https://account.accurate.id/")) assert.equal(call.headers["x-session-id"], undefined);
    else assert.equal(call.headers["x-session-id"], SESSION);
  },
  operations: {
    list_databases: { args: {}, request: { method: "GET", url: `${ACCOUNT}/db-list.do`, query: "absent" }, response: { body: { s: true, d: [{ id: 1156, alias: "PT Demo Example", admin: true }] } }, expect: { data: [{ id: 1156, alias: "PT Demo Example", admin: true }] } },
    open_database: { args: { database_id: 1156 }, request: { method: "GET", url: `${ACCOUNT}/open-db.do`, query: { id: "1156" } }, response: { body: { s: true, session: "x", host: HOST } } },
    list_sales_invoices: {
      args: { outstanding: true, overdue: true, customer_id: 50, transDate_op: "BETWEEN", transDate_from: "01/12/2026", transDate_to: "31/12/2026", fields: "id,number", sort: "transDate|desc", limit: 50, cursor: "2" },
      ...list("/sales-invoice/list.do", { "filter.outstanding": "true", "filter.overdue": "true", "filter.customerId.val": "50", "filter.transDate.op": "BETWEEN", "filter.transDate.val[0]": "01/12/2026", "filter.transDate.val[1]": "31/12/2026", fields: "id,number", "sp.sort": "transDate|desc", "sp.pageSize": "50", "sp.page": "2" }, [invoice]),
    },
    get_sales_invoice: get("/sales-invoice/detail.do", { number: "SI.2026.00001" }, invoice),
    list_sales_orders: { args: { keywords: "SO.2026" }, ...list("/sales-order/list.do", { "filter.keywords.val": "SO.2026", "sp.pageSize": "20" }, [{ id: 9, number: "SO.2026.00001" }]) },
    get_sales_order: get("/sales-order/detail.do", { record_id: 9 }, { id: 9, number: "SO.2026.00001" }),
    list_sales_receipts: { args: {}, ...list("/sales-receipt/list.do", { "sp.pageSize": "20" }, [{ id: 3, number: "SR.2026.00001" }]) },
    list_purchase_invoices: { args: { outstanding: true }, ...list("/purchase-invoice/list.do", { "filter.outstanding": "true", "sp.pageSize": "20" }, [{ id: 4, number: "PI.2026.00001" }]) },
    get_purchase_invoice: get("/purchase-invoice/detail.do", { record_id: 4 }, { id: 4, number: "PI.2026.00001" }),
    list_customers: { args: { suspended: false, keywords: "Maju" }, ...list("/customer/list.do", { "filter.suspended": "false", "filter.keywords.val": "Maju", "sp.pageSize": "20" }, [{ id: 11, name: "PT Maju Jaya" }]) },
    get_customer: get("/customer/detail.do", { record_id: 11 }, { id: 11, name: "PT Maju Jaya" }),
    list_vendors: { args: {}, ...list("/vendor/list.do", { "sp.pageSize": "20" }, [{ id: 21, name: "CV Sumber" }]) },
    get_vendor: get("/vendor/detail.do", { record_id: 21 }, { id: 21, name: "CV Sumber" }),
    list_items: { args: { fields: "id,name,no" }, ...list("/item/list.do", { fields: "id,name,no", "sp.pageSize": "20" }, [{ no: "100027", name: "Test Item", id: 1250 }]) },
    get_item: get("/item/detail.do", { record_id: 1250 }, { id: 1250, no: "100027", name: "Test Item", itemType: "INVENTORY" }),
    list_accounts: { args: { account_type: "ASSET", leaf_only: true }, ...list("/glaccount/list.do", { "filter.accountType.val": "ASSET", "filter.leafOnly": "true", "sp.pageSize": "20" }, [{ id: 1, no: "110101", name: "Kas" }]) },
    create_customer: { args: { name: "PT Maju Jaya", email: "finance@example.com", npwp_no: "01.234.567.8-901.000" }, request: { method: "POST", url: `${API}/customer/save.do`, query: "absent", json: { name: "PT Maju Jaya", email: "finance@example.com", npwpNo: "01.234.567.8-901.000" } }, response: { body: { s: true, r: { id: 11 }, d: ["Pelanggan berhasil disimpan"] } }, expect: { data: { id: 11 } } },
    create_sales_invoice: {
      args: { customer_no: "C.00001", trans_date: "01/12/2026", detail_items: [{ itemNo: "100027", quantity: 2, unitPrice: 150000 }] },
      request: { method: "POST", url: `${API}/sales-invoice/save.do`, query: "absent", json: { customerNo: "C.00001", transDate: "01/12/2026", detailItem: [{ itemNo: "100027", quantity: 2, unitPrice: 150000 }] } },
      response: { body: { s: true, r: { id: 1250, number: "SI.2026.00001" }, d: ["Faktur berhasil disimpan"] } },
      expect: { data: { id: 1250, number: "SI.2026.00001" } },
    },
  },
});
