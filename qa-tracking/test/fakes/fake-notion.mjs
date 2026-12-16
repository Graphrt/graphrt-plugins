/**
 * A local stand-in for the part of the Notion API the workflow uses: a database with one data source, `query` (with the
 * filter the workflow sends, evaluated for real, paged by `start_cursor` and `page_size`), `GET /pages/{id}`, `PATCH /pages/{id}`
 * and the file upload API (`POST /file_uploads`, `POST /file_uploads/{id}/send`, `PATCH /blocks/{id}/children`). It keeps the
 * pages in memory, so a second run sees what the first one wrote, and records every query, update, upload and attachment.
 */
import http from "node:http";

const DATABASE_ID = "11111111-1111-4111-8111-111111111111";
const DATA_SOURCE_ID = "22222222-2222-4222-8222-222222222222";

export const NOTION_IDS = { database: DATABASE_ID, dataSource: DATA_SOURCE_ID };

const text = (value) => (value ? [{ type: "text", text: { content: value }, plain_text: value }] : []);
const richText = (value) => ({ type: "rich_text", rich_text: text(value) });
const select = (name) => ({ type: "select", select: name ? { name } : null });

/**
 * Builds a page like Notion returns it.
 *
 * @param id - Page id (string)
 * @param row - `{component, trigger, event, params, notes, devNote, snippet, status, result, testNote}` (object)
 * @returns Notion page object (object)
 */
export function notionPage(id, row) {
  return {
    object: "page",
    id,
    properties: {
      Component: { type: "title", title: text(row.component) },
      Trigger: select(row.trigger),
      Event: richText(row.event),
      Params: richText(row.params),
      Notes: richText(row.notes),
      "Dev/Test Note": richText(row.devNote),
      "Snippet Web": richText(row.snippet),
      Status: { type: "status", status: row.status ? { name: row.status } : null },
      "Testing Result": select(row.result),
      "Test Note": richText(row.testNote),
    },
  };
}

function valueOf(property) {
  if (!property) return null;
  if (property.type === "select") return property.select?.name ?? null;
  if (property.type === "status") return property.status?.name ?? null;
  return null;
}

// Only the filter shapes the workflow sends: and / or, and equals / is_empty on select and status.
function matches(page, filter) {
  if (!filter) return true;
  if (filter.and) return filter.and.every((part) => matches(page, part));
  if (filter.or) return filter.or.some((part) => matches(page, part));
  const property = page.properties[filter.property];
  const current = valueOf(property);
  const condition = filter.select ?? filter.status;
  if (condition?.equals !== undefined) return current === condition.equals;
  if (condition?.is_empty !== undefined) return (current === null) === condition.is_empty;
  throw new Error(`the fake Notion does not understand this filter: ${JSON.stringify(filter)}`);
}

/**
 * Starts the fake Notion.
 *
 * @param pages - Initial pages, from notionPage (object[])
 * @param options - `{readOnly, failUploads}`: accept updates but do not keep them (a Notion that "forgets" writes); refuse every file upload (object)
 * @returns `{origin, pages, queries, updates, uploads, attachments, close()}` (Promise<object>)
 */
export async function startFakeNotion(pages, { readOnly = false, failUploads = false } = {}) {
  const store = new Map(pages.map((page) => [page.id, structuredClone(page)]));
  const queries = [];
  const updates = [];
  const uploads = new Map();
  const attachments = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      const isJson = (request.headers["content-type"] ?? "").includes("json");
      const body = isJson ? raw.toString("utf8") : "";
      const json = body ? JSON.parse(body) : {};
      const path = new URL(request.url, "http://local").pathname.replace(/^\/v1/, "");
      const reply = (status, payload) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "GET" && path === `/databases/${DATABASE_ID}`) return reply(200, { object: "database", id: DATABASE_ID, data_sources: [{ id: DATA_SOURCE_ID, name: "Tracking plan" }] });
      if (request.method === "POST" && path === `/data_sources/${DATA_SOURCE_ID}/query`) {
        queries.push(json);
        const matching = [...store.values()].filter((page) => matches(page, json.filter));
        const from = json.start_cursor === undefined ? 0 : Number(json.start_cursor);
        if (!Number.isInteger(from) || from < 0) return reply(400, { object: "error", status: 400, code: "validation_error", message: `fake Notion: bad start_cursor ${JSON.stringify(json.start_cursor)}` });
        const size = json.page_size ?? 100;
        const results = matching.slice(from, from + size);
        const hasMore = from + size < matching.length;
        return reply(200, { object: "list", results: structuredClone(results), has_more: hasMore, next_cursor: hasMore ? String(from + size) : null });
      }
      if (request.method === "POST" && path === "/file_uploads" && failUploads) return reply(400, { object: "error", status: 400, code: "validation_error", message: "fake Notion: uploads are refused" });
      if (request.method === "POST" && path === "/file_uploads") {
        const id = `ffffffff-0000-4000-8000-${String(uploads.size + 1).padStart(12, "0")}`;
        uploads.set(id, { id, filename: json.filename, content_type: json.content_type, size: 0, status: "pending" });
        return reply(200, { object: "file_upload", id, status: "pending", filename: json.filename });
      }
      const sendMatch = /^\/file_uploads\/([0-9a-f-]+)\/send$/i.exec(path);
      if (request.method === "POST" && sendMatch && uploads.has(sendMatch[1])) {
        const upload = uploads.get(sendMatch[1]);
        // The multipart body holds the PNG after its part headers: its length and signature are what the test checks.
        const start = raw.indexOf("\r\n\r\n") + 4;
        const end = raw.lastIndexOf("\r\n--");
        upload.bytes = raw.subarray(start, end);
        upload.size = upload.bytes.length;
        upload.status = "uploaded";
        return reply(200, { object: "file_upload", id: upload.id, status: "uploaded" });
      }
      const uploadMatch = /^\/file_uploads\/([0-9a-f-]+)$/i.exec(path);
      if (request.method === "GET" && uploadMatch && uploads.has(uploadMatch[1])) return reply(200, { object: "file_upload", id: uploadMatch[1], status: uploads.get(uploadMatch[1]).status, filename: uploads.get(uploadMatch[1]).filename });
      const childrenMatch = /^\/blocks\/([0-9a-f-]+)\/children$/i.exec(path);
      if (request.method === "PATCH" && childrenMatch && store.has(childrenMatch[1])) {
        attachments.push({ page_id: childrenMatch[1], children: json.children });
        return reply(200, { object: "list", results: json.children });
      }
      const pageMatch = /^\/pages\/([0-9a-f-]+)$/i.exec(path);
      if (pageMatch && store.has(pageMatch[1])) {
        const page = store.get(pageMatch[1]);
        if (request.method === "GET") return reply(200, structuredClone(page));
        if (request.method === "PATCH") {
          updates.push({ page_id: page.id, properties: json.properties });
          if (!readOnly) {
            for (const [name, value] of Object.entries(json.properties ?? {})) {
              const plain = (value.rich_text ?? []).map((part) => part.text?.content ?? "").join("");
              if (value.select !== undefined) page.properties[name] = { type: "select", select: value.select };
              else if (value.rich_text !== undefined) page.properties[name] = { type: "rich_text", rich_text: text(plain) };
              else if (value.status !== undefined) page.properties[name] = { type: "status", status: value.status };
            }
          }
          return reply(200, structuredClone(page));
        }
      }
      return reply(404, { object: "error", status: 404, code: "object_not_found", message: `fake Notion: ${request.method} ${path}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    pages: store,
    queries,
    updates,
    uploads,
    attachments,
    result: (id) => valueOf(store.get(id).properties["Testing Result"]),
    note: (id) => (store.get(id).properties["Test Note"].rich_text ?? []).map((part) => part.plain_text ?? part.text?.content ?? "").join(""),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
