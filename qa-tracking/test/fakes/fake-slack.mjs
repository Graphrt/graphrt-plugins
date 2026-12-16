/** A local stand-in for Slack's `chat.postMessage`: it records the messages and says ok. */
import http from "node:http";

export async function startFakeSlack() {
  const posts = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      let payload = {};
      try {
        payload = JSON.parse(body || "{}");
      } catch {
        payload = Object.fromEntries(new URLSearchParams(body));
      }
      response.writeHead(200, { "content-type": "application/json" });
      if (!request.url.startsWith("/api/chat.postMessage")) return response.end(JSON.stringify({ ok: false, error: "unknown_method" }));
      posts.push({ channel: payload.channel, text: payload.text, authorization: request.headers.authorization });
      response.end(JSON.stringify({ ok: true, channel: payload.channel, ts: `${posts.length}.000100`, message: { text: payload.text } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, posts, close: () => new Promise((resolve) => server.close(resolve)) };
}
