/**
 * Checks for sending and voiding envelopes: every signer, cc and template-role address is validated, and the recipients of
 * tool calls are checked against DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST (lib/recipient-policy.mjs). Local files for
 * `send_envelope_from_file` are read from DOCUSIGN_UPLOAD_DIR only (realpath on both sides, regular files, size caps) and
 * sent as base64 documents.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { readFileInput } from "./shared/rest-files.mjs";
import { assertRecipientsAllowed, normalizeAddresses } from "./recipient-policy.mjs";

export const SEND_OPT_IN_ENV = "DOCUSIGN_TOOL_ALLOW_SEND";
export const VOID_OPT_IN_ENV = "DOCUSIGN_TOOL_ALLOW_VOID";
export const RECIPIENT_ALLOWLIST_ENV = "DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST";
export const UPLOAD_DIR_ENV = "DOCUSIGN_UPLOAD_DIR";
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 10;
export const MAX_RECIPIENTS = 50;
const SUPPORTED_EXTENSIONS = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf", "txt", "png", "jpg", "jpeg"]);

const failInput = (message) => {
  throw new PluginError(message, { kind: "invalid_input" });
};

function readPeople(people, fieldName, { requireRole }) {
  if (!Array.isArray(people) || people.length === 0) failInput(`\`${fieldName}\` needs at least one person`);
  if (people.length > MAX_RECIPIENTS) failInput(`\`${fieldName}\` can have at most ${MAX_RECIPIENTS} people`);
  return people.map((person, index) => {
    const label = `${fieldName}[${index}]`;
    if (typeof person !== "object" || person === null || Array.isArray(person)) failInput(`\`${label}\` must be an object with name and email${requireRole ? " and roleName" : ""}`);
    const [email] = normalizeAddresses([person.email], `${label}.email`);
    if (typeof person.name !== "string" || person.name.trim() === "") failInput(`\`${label}.name\` is required: the name of the person who signs`);
    if (requireRole && (typeof person.roleName !== "string" || person.roleName.trim() === "")) failInput(`\`${label}.roleName\` is required: the role name from the template (see get_template)`);
    return { ...person, email, name: person.name.trim() };
  });
}

/** Signers of `send_envelope_from_file`: each gets a recipient id and routing order when not given. */
export function normalizeSigners(signers) {
  return readPeople(signers, "signers", { requireRole: false }).map((signer, index) => ({ recipientId: String(index + 1), routingOrder: String(index + 1), ...signer }));
}

/** Template roles of `send_envelope_from_template`. */
export function normalizeTemplateRoles(roles) {
  return readPeople(roles, "template_roles", { requireRole: true });
}

/**
 * Reads the files of a send into DocuSign document objects.
 *
 * @param filePaths - Absolute paths inside DOCUSIGN_UPLOAD_DIR (string[])
 * @param context - `{environment, signal}` (object)
 * @returns `[{documentBase64, name, fileExtension, documentId}]` (Promise<object[]>)
 */
export async function readDocuments(filePaths, { environment, signal }) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) failInput("`files` needs at least one file");
  if (filePaths.length > MAX_FILES) failInput(`\`files\` can have at most ${MAX_FILES} files`);
  const documents = [];
  for (const [index, filePath] of filePaths.entries()) {
    if (/^[a-z][a-z0-9+.-]+:\/\//i.test(String(filePath))) failInput(`\`files[${index}]\` must be a local path inside ${UPLOAD_DIR_ENV}, not a web address`);
    const file = await readFileInput(String(filePath), { paramName: `files[${index}]`, fileDirEnv: UPLOAD_DIR_ENV, environment, maxBytes: MAX_FILE_BYTES, signal });
    const extension = file.fileName.includes(".") ? file.fileName.split(".").pop().toLowerCase() : "";
    if (!SUPPORTED_EXTENSIONS.has(extension)) failInput(`\`files[${index}]\` has the type .${extension || "(none)"}, which DocuSign cannot sign; use ${[...SUPPORTED_EXTENSIONS].join(", ")}`);
    documents.push({ documentBase64: file.bytes.toString("base64"), name: file.fileName, fileExtension: extension, documentId: String(index + 1) });
  }
  return documents;
}

// Without the opt-in an agent is told so first (the operation itself refuses), before any recipient or file is looked at.
const needsOptIn = ({ source, environment }) => source === "tool" && environment?.[SEND_OPT_IN_ENV] !== "1";

/** Wraps `send_envelope_from_file`: the paths in `files` become document objects; signers are checked. */
export function wrapSendFromFile(operation) {
  return {
    ...operation,
    run: async (context) => {
      if (needsOptIn(context)) return operation.run(context);
      const signers = normalizeSigners(context.args.signers);
      const carbonCopies = context.args.carbon_copies ? readPeople(context.args.carbon_copies, "carbon_copies", { requireRole: false }).map((person, index) => ({ recipientId: String(signers.length + index + 1), routingOrder: String(signers.length + 1), ...person })) : undefined;
      assertRecipientsAllowed(context, [...signers, ...(carbonCopies ?? [])].map((person) => person.email), RECIPIENT_ALLOWLIST_ENV);
      const documents = await readDocuments(context.args.files, context);
      return operation.run({ ...context, args: { ...context.args, signers, ...(carbonCopies ? { carbon_copies: carbonCopies } : {}), files: documents } });
    },
  };
}

/** Wraps `send_envelope_from_template`: roles are checked against the allowlist for tools. */
export function wrapSendFromTemplate(operation) {
  return {
    ...operation,
    run: (context) => {
      if (needsOptIn(context)) return operation.run(context);
      const templateRoles = normalizeTemplateRoles(context.args.template_roles);
      assertRecipientsAllowed(context, templateRoles.map((role) => role.email), RECIPIENT_ALLOWLIST_ENV);
      return operation.run({ ...context, args: { ...context.args, template_roles: templateRoles } });
    },
  };
}
