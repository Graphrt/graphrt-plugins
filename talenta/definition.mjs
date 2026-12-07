/**
 * talenta plugin definition: Mekari Talenta Data API (https://documenter.getpostman.com/view/12246328/UVR5qp6v), the HR
 * system (HRIS) of Mekari: employees, branches, attendance, time off, overtime, timesheets and the turnover report of
 * the company that owns the HMAC credential. Built with the declarative REST layer (docs/declarative-plugins.md).
 *
 * Auth is Mekari HMAC (lib/mekari-hmac.mjs): TALENTA_CLIENT_ID and TALENTA_CLIENT_SECRET of an application made in the
 * Mekari Developer Center. TALENTA_ENVIRONMENT picks production or the sandbox.
 *
 * Agent policy: the plugin is read only, and payroll, salaries, loans and tax data are not offered at all. The employee
 * list holds personal data (address, identity number, birth date), so agents need TALENTA_TOOL_ALLOW_PERSONAL_DATA=1.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { createMekariAuthorize } from "./lib/mekari-hmac.mjs";

const PERSONAL_DATA_OPT_IN = "optIn:TALENTA_TOOL_ALLOW_PERSONAL_DATA";
const HOSTS = { production: "https://api.mekari.com/v2/talenta", sandbox: "https://sandbox-api.mekari.com/v2/talenta" };

/** Production or sandbox gateway, from TALENTA_ENVIRONMENT. */
export function resolveBaseUrl(environment) {
  const mode = (environment.TALENTA_ENVIRONMENT ?? "production").trim().toLowerCase();
  if (!Object.hasOwn(HOSTS, mode)) throw new Error("TALENTA_ENVIRONMENT must be production or sandbox");
  return HOSTS[mode];
}

const date = (label, extra = {}) => ({ in: "query", type: "string", description: `${label}, YYYY-MM-DD`, ...extra });
const ids = (label, wireName) => ({ in: "query", type: "string", wireName, description: `${label}: comma separated ids, e.g. 81214,81215` });
const pageOf = (dataPath, sizeParam) => ({ dataPath, pagePagination: { pageParam: "page", sizeParam, firstPage: 1, totalPagesPath: "data.pagination.last_page" }, maxLimit: 100, defaultLimit: 10 });
const sortOrder = { in: "query", type: "string", enum: ["asc", "desc"], description: "asc or desc" };
const requestStatuses = (values) => ({ in: "query", type: "string", description: `Comma separated: ${values}` });

const operations = [
  { name: "get_company_info", title: "Company details", description: "Name, address, phone and email of the company", path: "/v2/company/{company_id}/info", params: { company_id: { in: "path", type: "integer", required: true, description: "Company id of your Talenta account" } }, response: { dataPath: "data" } },
  {
    name: "list_branches",
    title: "List branches",
    description: "The branches of the company, sorted by id, 10 per page (up to 100)",
    path: "/v3/company/branches",
    params: { branch_name: { in: "query", type: "string", description: "Part of the branch name (not case sensitive)" } },
    response: pageOf("data.branches", "per_page"),
  },
  {
    name: "list_employees",
    title: "List employees",
    description: "Employee master data (name, employee id, branch, organization, job position, status, join and resign dates; also contact and identity details), 10 per page (up to 100)",
    path: "/v3/employees",
    toolPolicy: PERSONAL_DATA_OPT_IN,
    params: {
      user_ids: ids("Only these employees (Talenta user ids)", "user_ids"),
      branch: ids("Only these branches", "branch"),
      organization: ids("Only these organizations", "organization"),
      job_position: ids("Only these job positions", "job_position"),
      email: { in: "query", type: "string", description: "Only the employee with this email" },
      join_start_date: date("Joined on or after", { wireName: "join_start_date" }),
      join_end_date: date("Joined on or before", { wireName: "join_end_date" }),
      modified_start_date: date("Changed on or after", { wireName: "modified_start_date" }),
      modified_end_date: date("Changed on or before", { wireName: "modified_end_date" }),
    },
    response: pageOf("data.employees", "limit"),
  },
  {
    name: "attendance_summary",
    title: "Attendance of one day",
    description: "Who was scheduled and who clocked in and out on a date, with shift, schedule, late and overtime details, 10 per page (up to 100)",
    path: "/v3/attendance/summary-report",
    params: {
      date: date("The day", { required: true }),
      sort: { in: "query", type: "string", enum: ["id_employee", "full_name", "shift", "clock_in", "clock_out", "work_start", "work_end"], description: "Sort field" },
      order: sortOrder,
    },
    response: pageOf("data.summary_attendance_report", "limit"),
  },
  {
    name: "list_attendance_activities",
    title: "Clock in, clock out and break activity",
    description: "Every clock in, clock out and break start or end in a date range (at most the dates you give), with employee, branch and shift, 10 per page (up to 100)",
    path: "/v3/attendance/activities",
    params: {
      start_date: date("First day", { required: true }),
      end_date: date("Last day", { required: true }),
      sort_order: sortOrder,
      request_status: requestStatuses("Pending, Approved, Rejected"),
      resignation_status: { in: "query", type: "string", description: "1 active employees, 2 resigned employees, or 1,2" },
      branch_ids: ids("Only these branches", "branch_ids"),
      organization_ids: ids("Only these organizations", "organization_ids"),
      job_position_ids: ids("Only these job positions", "job_position_ids"),
    },
    response: pageOf("data.attendance_activities", "limit"),
  },
  {
    name: "list_time_off_requests",
    title: "Leave requests",
    description: "Leave (cuti) requests in a date range with policy, dates, reason and approval state",
    path: "/v2/time-off",
    params: {
      start_date: date("First day", { required: true }),
      end_date: date("Last day", { required: true }),
      status: { in: "query", type: "string", enum: ["approved", "pending", "cancelled", "rejected"], description: "Only this status" },
      user_id: { in: "query", type: "integer", description: "Only this employee (Talenta user id)" },
    },
    response: { dataPath: "data.time_off" },
  },
  {
    name: "list_overtime_requests",
    title: "Overtime requests",
    description: "Overtime requests in a date range (at most one year) with employee, date, duration, compensation type and status, 10 per page (up to 100)",
    path: "/v3/overtime/request",
    params: {
      start_date: date("First day", { required: true }),
      end_date: date("Last day, at most one year after the first", { required: true }),
      sort: { in: "query", type: "string", enum: ["full_name", "requested_date", "overtime_date", "compensation_type", "overtime_duration", "request_status"], description: "Sort field" },
      sort_order: sortOrder,
      request_status: requestStatuses("Pending, Approved, Rejected, Canceled"),
      employee_search: { in: "query", type: "string", description: "Employee name or id" },
      branch_ids: ids("Only these branches", "branch_ids"),
      organization_ids: ids("Only these organizations", "organization_ids"),
    },
    response: pageOf("data.overtime_requests", "limit"),
  },
  {
    name: "list_timesheets",
    title: "Timesheets",
    description: "Timesheet entries (task, activity, duration, date, assignee) for a period, 10 per page (up to 100)",
    path: "/v3/timesheet",
    params: {
      start_date: date("Timesheet start date from"),
      end_date: date("Timesheet start date to"),
      start_updated_date: date("Changed on or after"),
      end_updated_date: date("Changed on or before"),
    },
    response: pageOf("data.timesheets", "limit"),
  },
  {
    name: "turnover_report",
    title: "Employee turnover report",
    description: "Headcount, joiners and leavers for a year or a month, with the list of employees who resigned",
    path: "/v3/report/turnover-report",
    params: {
      year: { in: "query", type: "integer", required: true, min: 2000, max: 2100, description: "Report year, e.g. 2026" },
      month: { in: "query", type: "integer", min: 1, max: 12, description: "Report month; leave out for the whole year" },
      cutoff: { in: "query", type: "string", enum: ["attendance", "payroll"], description: "Required with month: which cutoff period defines the month" },
      branch_id: { in: "query", type: "integer", description: "Only this branch (0 is the head office)" },
      organization_id: { in: "query", type: "integer", description: "Only this organization" },
    },
    response: pageOf("data", "per_page"),
  },
];

export const restDefinition = defineRestPlugin({
  name: "talenta",
  version: "1.0.0-beta.1",
  description: "Mekari Talenta HR (read only): employees, branches, attendance, leave, overtime, timesheets and the turnover report; payroll and salary data are not offered, and the employee list needs an opt-in for agents",
  apiName: "Mekari Talenta Data API",
  baseUrl: resolveBaseUrl,
  allowedHostSuffix: ".mekari.com",
  extraEnv: ["TALENTA_CLIENT_ID", "TALENTA_ENVIRONMENT", "TALENTA_TOOL_ALLOW_PERSONAL_DATA"],
  auth: { type: "custom", env: "TALENTA_CLIENT_SECRET", authorize: createMekariAuthorize({ usernameEnv: "TALENTA_CLIENT_ID" }) },
  defaultHeaders: { accept: "application/json" },
  errors: { messagePath: ["message", "error.message", "error_description", "error"] },
  // Only the listed read paths: the HMAC credential also reaches payroll, loans and salary data, which stay out of reach.
  apiRequest: false,
  limits: { timeout_ms: 60000, max_concurrency: 4 },
  operations,
});

const readOperations = operations.map((operation) => operation.name);
export const pluginDefinition = withToolEffects(restDefinition, { read: readOperations });
