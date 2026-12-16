/**
 * File operations: Notion's three-step file upload (https://developers.notion.com/guides/data-apis/working-with-files-and-media).
 *
 *   1. POST /v1/file_uploads {mode: "single_part", filename, content_type}   -> {id, status: "pending"}
 *   2. POST /v1/file_uploads/{id}/send (multipart, field `file`)             -> {status: "uploaded"}
 *   3. attach the upload: a file/image/pdf/audio/video block, or an item in a Files property
 *
 * `upload_file` does steps 1 and 2 (nothing is visible in Notion yet; an upload nobody attaches within an hour expires),
 * `attach_file` does step 3. The source is an https URL or an absolute path inside NOTION_API_UPLOAD_DIR.
 * Step 3 appends, so it is never retried after an unknown outcome.
 */
import { readFileInput } from "../lib/shared/rest-files.mjs";
import { notionIdSegment, rejectInput, withWriteOutcomeHint } from "../lib/client.mjs";
import { PAGE_ID_PROPERTY } from "./common.mjs";

export const UPLOAD_DIR_ENV = "NOTION_API_UPLOAD_DIR";
// The grant graphrt's sandbox reads (shared/lib/operations.mjs folderGrantName): same folder, in graphrt's namespace.
export const UPLOAD_DIR_GRANT_ENV = "GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR";
// Notion's single-part limit is 20 MiB (5 MiB on the free plan; Notion answers validation_error above that).
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 120000;
const BLOCK_TYPES = ["file", "image", "pdf", "audio", "video"];
const FILE_UPLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uploadEnvironment(environment) {
  if (environment?.[UPLOAD_DIR_ENV] || !environment?.[UPLOAD_DIR_GRANT_ENV]) return environment;
  return { ...environment, [UPLOAD_DIR_ENV]: environment[UPLOAD_DIR_GRANT_ENV] };
}

function requireFileUploadId(fileUploadId) {
  const trimmed = String(fileUploadId ?? "").trim();
  if (!FILE_UPLOAD_ID_PATTERN.test(trimmed)) rejectInput("`file_upload_id` must be the `file_upload_id` that upload_file returned (a dashed UUID)");
  return trimmed;
}

async function uploadFile(context) {
  const { client, args, environment, signal } = context;
  const fileInput = await readFileInput(args.file, {
    paramName: "file",
    fileDirEnv: UPLOAD_DIR_ENV,
    environment: uploadEnvironment(environment),
    maxBytes: MAX_UPLOAD_BYTES,
    fetchImpl: client.fetchImpl,
    resolveHostAddresses: client.resolveHostAddresses,
    signal,
  });
  const filename = args.filename || fileInput.fileName;
  const contentType = args.content_type || fileInput.contentType;
  const created = await client.request({
    method: "POST",
    path: "/file_uploads",
    json: { mode: "single_part", filename, content_type: contentType },
    idempotent: true,
    signal,
  });
  const formData = new FormData();
  formData.append("file", new Blob([fileInput.bytes], { type: contentType }), filename);
  const sendRequest = client.request({
    method: "POST",
    path: `/file_uploads/${notionIdSegment(created.id)}/send`,
    body: formData,
    timeoutMs: UPLOAD_TIMEOUT_MS,
    signal,
  });
  const sent = await withWriteOutcomeHint(sendRequest, `GET /file_uploads/${created.id} with api_request; status "uploaded" means the bytes arrived`);
  return {
    data: { file_upload_id: created.id, filename, content_type: contentType, size: fileInput.bytes.length, status: sent?.status ?? "uploaded" },
    next_cursor: null,
  };
}

function buildFileBlock(blockType, fileUploadId, caption) {
  const content = { type: "file_upload", file_upload: { id: fileUploadId } };
  if (caption) content.caption = [{ type: "text", text: { content: caption } }];
  return { object: "block", type: blockType, [blockType]: content };
}

// An existing item is sent back unchanged so that appending does not drop it.
function keepExistingFile(existingFile) {
  if (existingFile?.type === "external") return { name: existingFile.name, type: "external", external: { url: existingFile.external?.url } };
  if (existingFile?.type === "file") return { name: existingFile.name, type: "file", file: existingFile.file };
  if (existingFile?.type === "file_upload") return { name: existingFile.name, type: "file_upload", file_upload: existingFile.file_upload };
  return rejectInput(`Cannot keep an existing file of type ${JSON.stringify(existingFile?.type)}; pass replace: true to overwrite the property`);
}

async function attachToProperty(context, fileUploadId) {
  const { client, args, signal } = context;
  const pagePath = `/pages/${notionIdSegment(args.page_id)}`;
  const page = args.replace ? undefined : await client.request({ path: pagePath, signal });
  if (page) assertFilesProperty(page, args.property_name);
  const existing = args.replace ? [] : page.properties[args.property_name].files.map(keepExistingFile);
  const name = args.name || (await client.request({ path: `/file_uploads/${notionIdSegment(fileUploadId)}`, signal })).filename;
  const files = [...existing, { name, type: "file_upload", file_upload: { id: fileUploadId } }];
  const request = client.request({ method: "PATCH", path: pagePath, json: { properties: { [args.property_name]: { files } } }, signal });
  return withWriteOutcomeHint(request, `get_page and read the "${args.property_name}" property before attaching again`);
}

function assertFilesProperty(page, propertyName) {
  const property = page?.properties?.[propertyName];
  if (!property) rejectInput(`Unknown property ${JSON.stringify(propertyName)}; properties are: ${Object.keys(page?.properties ?? {}).join(", ")}`);
  if (property.type !== "files") rejectInput(`Property ${JSON.stringify(propertyName)} is a ${property.type} property, not a Files property`);
}

async function attachFile(context) {
  const { client, args, signal } = context;
  const fileUploadId = requireFileUploadId(args.file_upload_id);
  if (args.property_name) {
    if (args.block_type || args.caption) rejectInput("`block_type` and `caption` apply to blocks; drop them when attaching to `property_name`");
    return { data: await attachToProperty(context, fileUploadId), next_cursor: null };
  }
  if (args.replace) rejectInput("`replace` only applies with `property_name`");
  const children = [buildFileBlock(args.block_type ?? "file", fileUploadId, args.caption)];
  const request = client.request({ method: "PATCH", path: `/blocks/${notionIdSegment(args.page_id)}/children`, json: { children }, signal });
  return { data: await withWriteOutcomeHint(request, "read the page with get_block_children before attaching again"), next_cursor: null };
}

export const fileOperations = [
  {
    name: "upload_file",
    title: "Upload file",
    description: `Upload a file to Notion (an https URL, or an absolute path inside $${UPLOAD_DIR_ENV}; at most 20 MiB) and return its file_upload_id. Nothing is visible until attach_file. Never retried after an unknown outcome.`,
    parameters: {
      type: "object",
      properties: {
        file: { type: "string", description: `An https URL, or an absolute path inside $${UPLOAD_DIR_ENV}` },
        filename: { type: "string", description: "File name shown in Notion (default: the source file's name)" },
        content_type: { type: "string", description: "MIME type, e.g. image/png (default: from the file extension)" },
      },
      required: ["file"],
    },
    run: uploadFile,
  },
  {
    name: "attach_file",
    title: "Attach file",
    description:
      "Attach an uploaded file (file_upload_id from upload_file) to a page: as a file/image/pdf/audio/video block at the end of the page or block, or as an item of a Files property (property_name; existing files are kept unless replace is true). Never retried after an unknown outcome.",
    parameters: {
      type: "object",
      properties: {
        file_upload_id: { type: "string", description: "`data.file_upload_id` from upload_file" },
        page_id: { ...PAGE_ID_PROPERTY, description: "Page id or URL (for a block attachment, a block id works too)" },
        property_name: { type: "string", description: "Name of a Files property to add the file to; without it the file becomes a block" },
        name: { type: "string", description: "Display name of the file in the Files property (default: the upload's file name)" },
        replace: { type: "boolean", description: "Files property only: replace the existing files instead of adding to them" },
        block_type: { type: "string", enum: BLOCK_TYPES, description: "Block attachment only: block kind (default file; use image for screenshots)" },
        caption: { type: "string", description: "Block attachment only: caption text" },
      },
      required: ["file_upload_id", "page_id"],
    },
    run: attachFile,
  },
];
