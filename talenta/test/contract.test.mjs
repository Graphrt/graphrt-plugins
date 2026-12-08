import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { pluginDefinition } from "../definition.mjs";

// Fixtures follow the example responses of Talenta's published Postman documentation (Talenta Data API V2, "MAG HMAC
// Backend Integration"): documenter.getpostman.com/view/12246328/UVR5qp6v.
const API = "https://api.mekari.com/v2/talenta";
const CLIENT_ID = "talenta-contract-client-id";
const pagination = { current_page: 1, last_page: 3, per_page: 10, total: 25, next_page_url: "https://api.mekari.com/v2/talenta/x?page=2" };
const wrapped = (key, rows) => ({ body: { message: "Success", data: { [key]: rows, pagination } } });
const get = (path, query) => ({ method: "GET", url: `${API}${path}`, query });

describeRestPluginContract(pluginDefinition, {
  environment: { TALENTA_CLIENT_ID: CLIENT_ID },
  checkAuth: (call, secret) => {
    const date = call.headers.date;
    assert.match(date, /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/);
    const url = new URL(call.url);
    const signature = createHmac("sha256", secret).update(`date: ${date}\n${call.method} ${url.pathname}${url.search} HTTP/1.1`).digest("base64");
    assert.equal(call.headers.authorization, `hmac username="${CLIENT_ID}", algorithm="hmac-sha256", headers="date request-line", signature="${signature}"`);
  },
  operations: {
    get_company_info: { args: { company_id: 3620 }, request: get("/v2/company/3620/info", "absent"), response: { body: { message: "get company info successfully", data: { company_name: "SDET STAGING API 1", hq_initial: "Pusat" } } }, expect: { data: { company_name: "SDET STAGING API 1", hq_initial: "Pusat" } } },
    list_branches: {
      args: { branch_name: "Jakarta", limit: 5, cursor: "2" },
      request: get("/v3/company/branches", { branch_name: "Jakarta", per_page: "5", page: "2" }),
      response: wrapped("branches", [{ branch_id: 37378, branch_name: "Branch 1", default_currency: "IDR" }]),
      expect: { data: [{ branch_id: 37378, branch_name: "Branch 1", default_currency: "IDR" }] },
    },
    list_employees: {
      args: { branch: "2078,2079", join_start_date: "2026-01-01", email: "a@example.com", limit: 20 },
      request: get("/v3/employees", { branch: "2078,2079", join_start_date: "2026-01-01", email: "a@example.com", limit: "20" }),
      response: wrapped("employees", [{ user_id: 2037214, employee_id: "ID000123", first_name: "A. Arif Rofiki", branch: "Jakarta" }]),
      expect: { data: [{ user_id: 2037214, employee_id: "ID000123", first_name: "A. Arif Rofiki", branch: "Jakarta" }] },
    },
    attendance_summary: {
      args: { date: "2022-12-02", sort: "clock_in", order: "asc", limit: 5 },
      request: get("/v3/attendance/summary-report", { date: "2022-12-02", sort: "clock_in", order: "asc", limit: "5" }),
      response: wrapped("summary_attendance_report", [{ user_id: 9611, employee_id: "TDI-28", schedule_date: "2022-12-02", clock_in: "08:00:00" }]),
      expect: { data: [{ user_id: 9611, employee_id: "TDI-28", schedule_date: "2022-12-02", clock_in: "08:00:00" }] },
    },
    list_attendance_activities: {
      args: { start_date: "2026-11-05", end_date: "2026-11-05", request_status: "Approved,Pending", branch_ids: "81214" },
      request: get("/v3/attendance/activities", { start_date: "2026-11-05", end_date: "2026-11-05", request_status: "Approved,Pending", branch_ids: "81214", limit: "10" }),
      response: wrapped("attendance_activities", [{ employee_id: "EMP-0001", activity_type: "clock_in" }]),
      expect: { data: [{ employee_id: "EMP-0001", activity_type: "clock_in" }] },
    },
    list_time_off_requests: {
      args: { start_date: "2020-01-01", end_date: "2020-12-29", user_id: 935848, status: "approved" },
      request: get("/v2/time-off", { start_date: "2020-01-01", end_date: "2020-12-29", user_id: "935848", status: "approved" }),
      response: { body: { message: "Success", data: { time_off: [{ id: "152344", policy_name: "Cuti Tahunan", start_date: "2020-11-19" }], total: 1 } } },
      expect: { data: [{ id: "152344", policy_name: "Cuti Tahunan", start_date: "2020-11-19" }] },
    },
    list_overtime_requests: {
      args: { start_date: "2026-01-01", end_date: "2026-05-31", sort: "overtime_date", sort_order: "desc" },
      request: get("/v3/overtime/request", { start_date: "2026-01-01", end_date: "2026-05-31", sort: "overtime_date", sort_order: "desc", limit: "10" }),
      response: wrapped("overtime_requests", [{ request_id: "REQ-43771885", request_status: "Approved" }]),
      expect: { data: [{ request_id: "REQ-43771885", request_status: "Approved" }] },
    },
    list_timesheets: {
      args: { start_date: "2023-10-01", end_date: "2023-10-30" },
      request: get("/v3/timesheet", { start_date: "2023-10-01", end_date: "2023-10-30", limit: "10" }),
      response: wrapped("timesheets", [{ id: 1002500, activity: "coba" }]),
      expect: { data: [{ id: 1002500, activity: "coba" }] },
    },
    turnover_report: {
      args: { year: 2026, month: 6, cutoff: "attendance", branch_id: 0 },
      request: get("/v3/report/turnover-report", { year: "2026", month: "6", cutoff: "attendance", branch_id: "0", per_page: "10" }),
      response: { body: { status: "success", data: { report_scope: "monthly", year: 2026, total_active_employees: 22, total_resigned_employees: 2, turnover_details: [], pagination } } },
      expect: { data: { report_scope: "monthly", year: 2026, total_active_employees: 22, total_resigned_employees: 2, turnover_details: [], pagination } },
    },
  },
});
