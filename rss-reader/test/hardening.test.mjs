/**
 * Review fixes: linear-time HTML stripping, own-property entity lookups, DOCTYPE skipping that honours quotes and
 * comments, http(s)-only links, strict dates and JSON Feed type checks.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { htmlToPlainText } from "../lib/html-text.mjs";
import { parseXml, textContent } from "../lib/xml-parser.mjs";
import { normalizeFeed, toIsoDate } from "../lib/feed-normalizer.mjs";

const OPTIONS = { includeContent: true, contentFormat: "text", maxContentChars: 1000 };

function timeIt(work) {
  const started = performance.now();
  const result = work();
  return { result, elapsedMs: performance.now() - started };
}

test("htmlToPlainText is linear on unclosed scripts, styles, comments and tags", () => {
  const hostileInputs = ["<script>".repeat(200000), "<style>".repeat(200000), "<!--".repeat(200000), "<a ".repeat(200000), "<br".repeat(200000), "&amp".repeat(200000)];
  for (const html of hostileInputs) {
    const { elapsedMs } = timeIt(() => htmlToPlainText(html));
    assert.ok(elapsedMs < 500, `${html.slice(0, 10)}… took ${Math.round(elapsedMs)} ms`);
  }
});

test("htmlToPlainText still drops scripts, styles and comments and keeps text", () => {
  assert.equal(htmlToPlainText("<p>A <b>b</b></p><script>x()</script><style>p{}</style><!-- c -->C<br>D"), "A b\nC\nD");
  assert.equal(htmlToPlainText("before<script>never closed"), "before");
  assert.equal(htmlToPlainText("a < b and c > d"), "a < b and c > d");
});

test("entity names that are Object.prototype keys stay literal", () => {
  assert.equal(htmlToPlainText("&constructor; &toString; &amp;"), "&constructor; &toString; &");
  assert.equal(textContent(parseXml("<a>&constructor;&hasOwnProperty;&lt;</a>")), "&constructor;&hasOwnProperty;<");
});

test("the DOCTYPE skip honours quoted strings and comments inside the internal subset", () => {
  const root = parseXml(`<!DOCTYPE r [ <!ENTITY a "]>"> <!-- ]> --> <!ENTITY b ']>'> ]><r>ok</r>`);
  assert.equal(textContent(root), "ok");
  const tricky = parseXml(`<!DOCTYPE r SYSTEM "x>y.dtd"><r>fine</r>`);
  assert.equal(textContent(tricky), "fine");
});

test("non-http(s) item and feed links and enclosure URLs are dropped", () => {
  const feed = `<rss><channel><title>t</title><link>javascript:alert(1)</link><item><title>i</title><link>javascript:alert(1)</link><guid>data:text/html,x</guid>
    <enclosure url="file:///etc/passwd" type="text/plain"/><enclosure url="https://ok.example/a.mp3" type="audio/mpeg"/></item></channel></rss>`;
  const { feed: channel, items } = normalizeFeed(feed, OPTIONS);
  assert.equal(channel.link, null);
  assert.equal(items[0].link, null);
  assert.deepEqual(items[0].enclosures.map((enclosure) => enclosure.url), ["https://ok.example/a.mp3"]);
});

test("dates: only RFC 822 and ISO 8601 are parsed; other text is kept raw", () => {
  assert.equal(toIsoDate("Wed, 18 Nov 2026 09:00:00 +0000"), "2026-11-18T09:00:00.000Z");
  assert.equal(toIsoDate("18 Nov 2026 09:00 GMT"), "2026-11-18T09:00:00.000Z");
  assert.equal(toIsoDate("2026-11-18T09:00:00+01:00"), "2026-11-18T08:00:00.000Z");
  assert.equal(toIsoDate("2026-11-18"), "2026-11-18T00:00:00.000Z");
  assert.equal(toIsoDate("1"), "1");
  assert.equal(toIsoDate("next tuesday 2026"), "next tuesday 2026");
  assert.equal(toIsoDate("Wed, 31 Feb 2026 09:00:00 GMT"), "Wed, 31 Feb 2026 09:00:00 GMT");
});

test("JSON Feed: ids must be strings or numbers, items objects, urls http(s)", () => {
  const document = JSON.stringify({
    version: "https://jsonfeed.org/version/1.1",
    home_page_url: "javascript:alert(1)",
    items: [{ id: { nested: true }, url: "https://ok.example/1", title: 5 }, { id: 7, url: "ftp://x/y" }, "not an item", null],
  });
  const { feed, items } = normalizeFeed(document, OPTIONS);
  assert.equal(feed.link, null);
  assert.equal(items.length, 2);
  assert.equal(items[0].id, "https://ok.example/1");
  assert.equal(items[0].title, null);
  assert.equal(items[1].id, "7");
  assert.equal(items[1].link, null);
  assert.throws(() => normalizeFeed(JSON.stringify({ version: "https://jsonfeed.org/version/1", items: {} }), OPTIONS), { kind: "api_error" });
});

// ---- SSRF, redirects, size caps and entity expansion, driven through the operations ----
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

const AS_TOOL = { source: "tool" };
const FEED = "<rss><channel><title>t</title><item><title>one</title></item></channel></rss>";
const publicResolver = async () => ["93.184.216.34"];

function createRunner(responses, { environment = {}, resolveHostAddresses = publicResolver } = {}) {
  const fetchImpl = createRecordingFetch(responses);
  return { runOperation: createOperationRunner(pluginDefinition, environment, { fetchImpl, resolveHostAddresses }), fetchImpl };
}

test("read_feed refuses every spelling of an internal address before any request", async () => {
  const { runOperation, fetchImpl } = createRunner([]);
  const hostile = [
    "https://127.0.0.1/f", "https://2130706433/f", "https://0x7f.0.0.1/f", "https://0177.0.0.1/f", "https://127.1/f", "https://0.0.0.0/f",
    "https://[::1]/f", "https://[::]/f", "https://[::ffff:127.0.0.1]/f", "https://[::ffff:7f00:1]/f", "https://[64:ff9b::7f00:1]/f", "https://[fe80::1]/f", "https://[fd00::1]/f",
    "https://169.254.169.254/latest/meta-data", "https://10.1.2.3/f", "https://172.16.0.1/f", "https://192.168.1.1/f", "https://100.64.0.1/f",
    "https://localhost/f", "https://LOCALHOST/f", "https://app.localhost/f",
  ];
  for (const url of hostile) {
    await assert.rejects(runOperation("read_feed", { url }, AS_TOOL), { kind: "invalid_input" }, url);
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test("read_feed refuses a name that resolves to any internal address (mixed answers, rebinding-style A records)", async () => {
  const { runOperation, fetchImpl } = createRunner([], { resolveHostAddresses: async () => ["93.184.216.34", "127.0.0.1"] });
  await assert.rejects(runOperation("read_feed", { url: "https://evil.example.com/f" }, AS_TOOL), { kind: "invalid_input", message: /public/ });
  const empty = createRunner([], { resolveHostAddresses: async () => [] });
  await assert.rejects(empty.runOperation("read_feed", { url: "https://evil.example.com/f" }, AS_TOOL), { kind: "invalid_input" });
  assert.equal(fetchImpl.calls.length, 0);
});

test("read_feed refuses non-https schemes, malformed URLs and URLs with credentials without echoing the password", async () => {
  const { runOperation, fetchImpl } = createRunner([]);
  for (const url of ["http://news.example.com/f", "file:///etc/passwd", "ftp://news.example.com/f", "gopher://news.example.com/", "//news.example.com/f", "not a url", "javascript:alert(1)"]) {
    await assert.rejects(runOperation("read_feed", { url }, AS_TOOL), { kind: "invalid_input" }, url);
  }
  await assert.rejects(runOperation("read_feed", { url: "https://user:hunter2-pass@news.example.com/f" }, AS_TOOL), (error) => error.kind === "invalid_input" && !error.message.includes("hunter2"));
  await assert.rejects(runOperation("read_feed", { url: `https://news.example.com/${"a".repeat(3000)}` }, AS_TOOL), { kind: "invalid_input", message: /2048/ });
  assert.equal(fetchImpl.calls.length, 0);
});

test("redirects: each hop is checked, https only, bounded, and a missing Location is refused", async () => {
  const toHttp = createRunner([{ status: 301, headers: { location: "http://news.example.com/f" } }]);
  await assert.rejects(toHttp.runOperation("read_feed", { url: "https://news.example.com/f" }, AS_TOOL), { kind: "invalid_input", message: /https/ });
  const relativeToLocal = createRunner([{ status: 302, headers: { location: "https://localhost/admin" } }]);
  await assert.rejects(relativeToLocal.runOperation("read_feed", { url: "https://news.example.com/f" }, AS_TOOL), { kind: "invalid_input" });
  const toMappedIpv6 = createRunner([{ status: 307, headers: { location: "https://[::ffff:a9fe:a9fe]/latest" } }]);
  await assert.rejects(toMappedIpv6.runOperation("read_feed", { url: "https://news.example.com/f" }, AS_TOOL), { kind: "invalid_input" });
  const loop = createRunner(Array.from({ length: 10 }, () => ({ status: 302, headers: { location: "https://news.example.com/f" } })));
  await assert.rejects(loop.runOperation("read_feed", { url: "https://news.example.com/f" }, AS_TOOL), { kind: "invalid_input", message: /redirected more than/ });
  assert.ok(loop.fetchImpl.calls.length <= 6);
  const noLocation = createRunner([{ status: 302 }]);
  await assert.rejects(noLocation.runOperation("read_feed", { url: "https://news.example.com/f" }, AS_TOOL), { kind: "invalid_input", message: /Location/ });
  const fine = createRunner([{ status: 301, headers: { location: "/feed2.xml" } }, { body: FEED, headers: { "content-type": "application/xml" } }]);
  const { data } = await fine.runOperation("read_feed", { url: "https://news.example.com/f" }, AS_TOOL);
  assert.equal(data.items[0].title, "one");
  assert.equal(fine.fetchImpl.calls[1].url, "https://news.example.com/feed2.xml");
  assert.ok(fine.fetchImpl.calls.every((call) => call.method === "GET" && call.headers.cookie === undefined && call.headers.authorization === undefined));
});

test("read_feed enforces the byte cap while streaming, even without a Content-Length", async () => {
  const chunk = new TextEncoder().encode("x".repeat(30000));
  const streamingFetch = async () => new Response(new ReadableStream({
    pull(controller) {
      controller.enqueue(chunk);
    },
  }), { status: 200, headers: { "content-type": "application/xml" } });
  const runOperation = createOperationRunner(pluginDefinition, { RSS_READER_MAX_FEED_BYTES: "65536" }, { fetchImpl: streamingFetch, resolveHostAddresses: publicResolver });
  await assert.rejects(runOperation("read_feed", { url: "https://news.example.com/endless" }, AS_TOOL), { kind: "invalid_input", message: /65536/ });
});

test("read_feed: a hanging server ends as a timeout, not a hang", async () => {
  const hangingFetch = (url, { signal }) => new Promise((resolvePromise, rejectPromise) => signal.addEventListener("abort", () => rejectPromise(signal.reason)));
  const runOperation = createOperationRunner(pluginDefinition, { RSS_READER_TIMEOUT_MS: "1000" }, { fetchImpl: hangingFetch, resolveHostAddresses: publicResolver });
  const keepEventLoopAlive = setInterval(() => {}, 100); // AbortSignal.timeout timers do not keep the process alive
  try {
    await assert.rejects(runOperation("read_feed", { url: "https://news.example.com/slow" }, AS_TOOL), { kind: "network_error", message: /timed out/ });
  } finally {
    clearInterval(keepEventLoopAlive);
  }
});

test("parse_feed: entity bombs and DOCTYPE tricks cost no memory and never expand", async () => {
  const { runOperation } = createRunner([]);
  const bomb = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;"><!ENTITY x SYSTEM "file:///etc/passwd"><!ENTITY y SYSTEM "https://127.0.0.1/secret">]>
    <rss><channel><title>&c;</title><item><title>&x;&y;</title><description>%a;</description></item></channel></rss>`;
  const started = performance.now();
  const { data } = await runOperation("parse_feed", { content: bomb }, AS_TOOL);
  assert.ok(performance.now() - started < 500);
  assert.equal(data.feed.title, "&c;");
  assert.equal(data.items[0].title, "&x;&y;");
  assert.equal(data.items[0].summary, "%a;");
  const parameterEntity = `<!DOCTYPE rss [<!ENTITY % remote SYSTEM "https://evil.example/e.dtd">%remote;]><rss><channel><title>ok</title></channel></rss>`;
  assert.equal((await runOperation("parse_feed", { content: parameterEntity }, AS_TOOL)).data.feed.title, "ok");
  const hugeCharacterReferences = `<rss><channel><title>${"&#x41;".repeat(200000)}</title></channel></rss>`;
  assert.equal((await runOperation("parse_feed", { content: hugeCharacterReferences }, AS_TOOL)).data.feed.title.length, 200000);
});

test("parse_feed refuses input over the byte cap and unbounded nesting", async () => {
  const { runOperation } = createRunner([], { environment: { RSS_READER_MAX_FEED_BYTES: "65536" } });
  await assert.rejects(runOperation("parse_feed", { content: `<rss>${"é".repeat(40000)}</rss>` }, AS_TOOL), { kind: "invalid_input", message: /65536/ });
  await assert.rejects(runOperation("parse_feed", { content: `<rss>${"<a>".repeat(5000)}` }, AS_TOOL), { kind: "api_error", message: /deep/ });
});
