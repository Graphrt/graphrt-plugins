/**
 * Input checks that Asana would only reject with a vague 400 (or, for list_tasks, silently answer with the wrong
 * scope). They run before any request, for nodes and tools alike, and say in plain words what to fix.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

const present = (value) => value !== undefined && value !== null && String(value).trim() !== "";
const invalid = (message) => new PluginError(message, { kind: "invalid_input" });

function assertFormat(args, field, pattern, hint) {
  if (present(args[field]) && !pattern.test(String(args[field]).trim())) throw invalid(`${field} must look like ${hint}`);
}

/** Dates on task writes: due_on/start_on are YYYY-MM-DD, due_at is a full ISO 8601 time with a zone. */
export function assertTaskDates(args) {
  assertFormat(args, "due_on", DATE_ONLY, "2026-12-31 (year-month-day)");
  assertFormat(args, "start_on", DATE_ONLY, "2026-12-31 (year-month-day)");
  assertFormat(args, "due_at", DATE_TIME, "2026-12-31T17:00:00Z (date, time and time zone)");
  if (present(args.due_on) && present(args.due_at)) throw invalid("Give either due_on (a date) or due_at (a date and time), not both");
}

const CHECKS = {
  list_tasks(args) {
    const scopes = [present(args.project_gid), present(args.section_gid), present(args.assignee) || present(args.workspace_gid)].filter(Boolean).length;
    if (scopes !== 1) throw invalid("list_tasks needs exactly one of: project_gid, section_gid, or assignee together with workspace_gid");
    if (present(args.assignee) !== present(args.workspace_gid) && !present(args.project_gid) && !present(args.section_gid)) {
      throw invalid("assignee and workspace_gid must be given together");
    }
  },
  create_task(args) {
    if (!present(args.workspace_gid) && !(Array.isArray(args.project_gids) && args.project_gids.length > 0)) {
      throw invalid("create_task needs a workspace_gid or at least one project in project_gids");
    }
    assertTaskDates(args);
  },
  update_task(args) {
    const fields = ["name", "notes", "html_notes", "assignee", "due_on", "due_at", "start_on", "completed"];
    if (!fields.some((field) => present(args[field]))) throw invalid(`update_task needs at least one thing to change: ${fields.join(", ")}`);
    assertTaskDates(args);
  },
  create_subtask: assertTaskDates,
  add_comment(args) {
    if (!present(args.text) && !present(args.html_text)) throw invalid("add_comment needs text (or html_text)");
    if (present(args.text) && present(args.html_text)) throw invalid("Give either text or html_text, not both");
  },
};

/**
 * Wraps an operation so its input is checked before the request.
 *
 * @param operation - Generated operation (object)
 * @returns The operation unchanged when it has no check, else one with a checked run (object)
 */
export function validateInput(operation) {
  const check = CHECKS[operation.name];
  if (!check) return operation;
  return {
    ...operation,
    run: (context) => {
      check(context.args ?? {});
      return operation.run(context);
    },
  };
}
