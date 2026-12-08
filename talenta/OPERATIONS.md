# talenta operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `talenta.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `get_company_info` | Name, address, phone and email of the company | **company_id** |
| `list_branches` | The branches of the company, sorted by id, 10 per page (up to 100) | branch_name, cursor, limit |
| `list_employees` | Employee master data (name, employee id, branch, organization, job position, status, join and resign dates; also contact and identity details), 10 per page (up to 100) (as an agent tool only when TALENTA_TOOL_ALLOW_PERSONAL_DATA=1) | user_ids, branch, organization, job_position, email, join_start_date, join_end_date, modified_start_date, modified_end_date, cursor, limit |
| `attendance_summary` | Who was scheduled and who clocked in and out on a date, with shift, schedule, late and overtime details, 10 per page (up to 100) | **date**, sort, order, cursor, limit |
| `list_attendance_activities` | Every clock in, clock out and break start or end in a date range (at most the dates you give), with employee, branch and shift, 10 per page (up to 100) | **start_date**, **end_date**, sort_order, request_status, resignation_status, branch_ids, organization_ids, job_position_ids, cursor, limit |
| `list_time_off_requests` | Leave (cuti) requests in a date range with policy, dates, reason and approval state | **start_date**, **end_date**, status, user_id |
| `list_overtime_requests` | Overtime requests in a date range (at most one year) with employee, date, duration, compensation type and status, 10 per page (up to 100) | **start_date**, **end_date**, sort, sort_order, request_status, employee_search, branch_ids, organization_ids, cursor, limit |
| `list_timesheets` | Timesheet entries (task, activity, duration, date, assignee) for a period, 10 per page (up to 100) | start_date, end_date, start_updated_date, end_updated_date, cursor, limit |
| `turnover_report` | Headcount, joiners and leavers for a year or a month, with the list of employees who resigned | **year**, month, cutoff, branch_id, organization_id, cursor, limit |
