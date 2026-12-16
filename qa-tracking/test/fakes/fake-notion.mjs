/**
 * A local stand-in for the part of the Notion API the workflow uses: a database with one data source, `query` (with the
 * filter the workflow sends, evaluated for real), `GET /pages/{id}` and `PATCH /pages/{id}`. It keeps the pages in memory,
 * so a second run sees what the first one wrote, and records every query and update for the assertions.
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
 * @param options - `{readOnly}`: accept updates but do not keep them (a Notion that "forgets" writes) (object)
 * @returns `{origin, pages, queries, updates, close()}` (Promise<object>)
 */
export async function startFakeNotion(pages, { readOnly = false } = {}) {
  const store = new Map(pages.map((page) => [page.id, structuredClone(page)]));
  const queries = [];
  const updates = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      const path = new URL(request.url, "http://local").pathname.replace(/^\/v1/, "");
      const reply = (status, payload) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "GET" && path === `/databases/${DATABASE_ID}`) return reply(200, { object: "database", id: DATABASE_ID, data_sources: [{ id: DATA_SOURCE_ID, name: "Tracking plan" }] });
      if (request.method === "POST" && path === `/data_sources/${DATA_SOURCE_ID}/query`) {
        queries.push(json);
        const results = [...store.values()].filter((page) => matches(page, json.filter)).slice(0, json.page_size ?? 100);
        return reply(200, { object: "list", results: structuredClone(results), has_more: false, next_cursor: null });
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
    result: (id) => valueOf(store.get(id).properties["Testing Result"]),
    note: (id) => (store.get(id).properties["Test Note"].rich_text ?? []).map((part) => part.plain_text ?? part.text?.content ?? "").join(""),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
