/**
 * A local stand-in for an OpenAI-compatible chat-completions endpoint (streaming, tool calls, usage). It answers from a
 * function the test gives it and counts every request, so a test can say exactly how many model calls a run made.
 * Nothing here talks to a real model.
 */
import http from "node:http";

/**
 * Starts the fake model.
 *
 * @param respond - `(request) => value`: for a request with `tools` (parameter-extractor) the value is the arguments object of the tool call; otherwise a string or an object, sent as the message text (function)
 * @returns `{origin, calls, close()}`; `calls` holds the parsed request bodies in order (Promise<object>)
 */
export async function startFakeLlm(respond) {
  const calls = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      calls.push(json);
      const result = respond(json);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: `chatcmpl-${calls.length}`, object: "chat.completion.chunk", created: 1, model: json.model };
      const send = (extra) => response.write(`data: ${JSON.stringify({ ...base, ...extra })}\n\n`);
      if (json.tools?.length) {
        const call = { index: 0, id: `call_${calls.length}`, type: "function", function: { name: json.tools[0].function.name, arguments: JSON.stringify(result) } };
        send({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        send({ choices: [{ index: 0, delta: { role: "assistant", content: typeof result === "string" ? result : JSON.stringify(result) }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      }
      send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}
