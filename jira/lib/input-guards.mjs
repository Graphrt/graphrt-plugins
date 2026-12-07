/**
 * Input checks that the declarative parameter schema cannot express (no `pattern`): blank keys, JQL or summaries,
 * real calendar due dates, ADF values that are not documents, and the
 * "project or issue_key" rule. They run before any request so a wrong value gives a clear `invalid_input` instead
 * of a confusing Jira error.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const DUE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Path keys are percent-encoded by the REST layer (so "../x" cannot leave its segment); blank ones are refused here.
const NOT_BLANK_ARGUMENTS = ["issue_key", "project_key", "project", "parent_key", "jql", "summary", "transition_id", "issue_type", "account_id", "assignee_account_id"];

function invalid(message) {
  return new PluginError(message, { kind: "invalid_input" });
}

/**
 * Throws `invalid_input` when an argument of the call is malformed.
 *
 * @param args - Call arguments (object)
 * @throws PluginError - A blank value, date or plain-text body is malformed (invalid_input)
 *
 * @example
 * assertValidArguments({ issue_key: "OPS-1" }); // ok
 * assertValidArguments({ issue_key: "  " }); // throws
 */
export function assertValidArguments(args) {
  for (const argumentName of NOT_BLANK_ARGUMENTS) {
    const value = args[argumentName];
    if (typeof value === "string" && value.trim() === "") throw invalid(`\`${argumentName}\` is blank`);
  }
  if (args.due_date !== undefined && !isCalendarDate(args.due_date)) throw invalid("`due_date` must be a real date as YYYY-MM-DD, e.g. 2026-03-31");
  for (const argumentName of ["body", "description"]) {
    const value = args[argumentName];
    if (value !== undefined && (value === null || typeof value !== "object" || Array.isArray(value) || value.type !== "doc")) {
      throw invalid(`\`${argumentName}\` must be an ADF document ({"type":"doc","version":1,"content":[...]}); use the plain-text parameter for simple text`);
    }
  }
}

function isCalendarDate(value) {
  if (typeof value !== "string" || !DUE_DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

/**
 * Wraps every operation so `assertValidArguments` runs first, and `find_assignable_users` needs `project` or `issue_key`.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns A new definition (object)
 *
 * @example
 * export const pluginDefinition = withInputGuards(baseDefinition);
 */
export function withInputGuards(pluginDefinition) {
  const operations = pluginDefinition.operations.map((operation) => {
    if (operation.name === "api_request") return operation;
    const run = (context) => {
      const args = context.args ?? {};
      assertValidArguments(args);
      if (operation.name === "find_assignable_users" && args.project === undefined && args.issue_key === undefined) {
        throw invalid("`find_assignable_users` needs `project` or `issue_key`");
      }
      return operation.run(context);
    };
    return { ...operation, run };
  });
  return { ...pluginDefinition, operations };
}
