/**
 * The QA analytics-tracking use case end to end with fixtures: read the Component/Trigger/Event/Params/Notes database,
 * write the Testing Result and Test Note back, attach the screenshot.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DATA_SOURCE_ID, PAGE_ID, runWithResponses } from "./helpers.mjs";

const richText = (content) => [{ type: "text", text: { content } }];
const SPEC_SCHEMA = {
  object: "data_source",
  id: DATA_SOURCE_ID,
  properties: {
    Component: { id: "title", type: "title" },
    Trigger: { id: "t", type: "select" },
    Event: { id: "e", type: "rich_text" },
    Params: { id: "p", type: "rich_text" },
    Notes: { id: "n", type: "rich_text" },
    "Testing Result": { id: "r", type: "select" },
    "Test Note": { id: "tn", type: "rich_text" },
  },
};

test("query_database returns the Component/Trigger/Event/Params/Notes rows with a filter on the result", async () => {
  const row = {
    object: "page",
    id: PAGE_ID,
    properties: {
      Component: { type: "title", title: richText("Login button") },
      Trigger: { type: "select", select: { name: "click" } },
      Event: { type: "rich_text", rich_text: richText("login_click") },
      Params: { type: "rich_text", rich_text: richText('{"method":"email"}') },
    },
  };
  const { output, calls } = await runWithResponses("query_database", {
    data_source_id: DATA_SOURCE_ID,
    filter: '{"property": "Testing Result", "select": {"is_empty": true}}',
    limit: 50,
  }, [{ body: { results: [row], has_more: false, next_cursor: null } }]);
  assert.equal(calls[0].path, `/v1/data_sources/${DATA_SOURCE_ID}/query`);
  assert.deepEqual(calls[0].json, { filter: { property: "Testing Result", select: { is_empty: true } }, page_size: 50 });
  assert.equal(output.data.results[0].properties.Event.rich_text[0].text.content, "login_click");
});

test("update_page_properties writes Testing Result (select) and Test Note (rich text) from simple values", async () => {
  const page = { object: "page", properties: Object.fromEntries(Object.entries(SPEC_SCHEMA.properties).map(([name, schema]) => [name, schema])) };
  const { calls } = await runWithResponses("update_page_properties", {
    page_id: PAGE_ID,
    values: { "Testing Result": "Pass", "Test Note": "web: login_click fired once, params match" },
  }, [{ body: page }, { body: {} }], "node");
  assert.deepEqual(calls[1].json, {
    properties: {
      "Testing Result": { select: { name: "Pass" } },
      "Test Note": { rich_text: richText("web: login_click fired once, params match") },
    },
  });
});

test("update_page_properties writes a status-typed Testing Result too", async () => {
  const page = { properties: { "Testing Result": { id: "r", type: "status" } } };
  const { calls } = await runWithResponses("update_page_properties", { page_id: PAGE_ID, values: { "Testing Result": "Fail" } }, [{ body: page }, { body: {} }]);
  assert.deepEqual(calls[1].json, { properties: { "Testing Result": { status: { name: "Fail" } } } });
});

test("update_page_properties: the `_raw` keys graphrt adds inside `values` are not sent to Notion as properties", async () => {
  const { runWithResponses, PAGE_ID } = await import("./helpers.mjs");
  const page = { object: "page", id: PAGE_ID, properties: { "Testing Result": { id: "a", type: "select" }, "Test Note": { id: "b", type: "rich_text" } } };
  const { calls } = await runWithResponses(
    "update_page_properties",
    { page_id: PAGE_ID, values: { "Testing Result": "Pass", "Testing Result_raw": "{{#put.verdict#}}", "Test Note": "ok", "Test Note_raw": "{{#put.note#}}" } },
    [{ body: page }, { body: page }],
    "node",
  );
  const patch = calls.find((call) => call.method === "PATCH");
  assert.deepEqual(Object.keys(JSON.parse(patch.body).properties), ["Testing Result", "Test Note"]);
});

test("query_database: an empty cursor is no start_cursor (a workflow loop starts with an empty one)", async () => {
  const { runWithResponses, DATA_SOURCE_ID } = await import("./helpers.mjs");
  const { calls } = await runWithResponses("query_database", { data_source_id: DATA_SOURCE_ID, cursor: "", limit: 5 }, [{ body: { results: [], has_more: false, next_cursor: null } }], "node");
  assert.deepEqual(JSON.parse(calls[0].body), { page_size: 5 });
});
