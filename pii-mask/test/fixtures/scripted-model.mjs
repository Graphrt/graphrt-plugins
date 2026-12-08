/**
 * A scripted model for tests: an OpenAI-compatible chat endpoint on localhost that answers from a function and keeps
 * every request it received, so a test can check what a real model would have been sent. It serves both a plain
 * JSON answer and a streamed one. Used by the end-to-end test and to record the cassettes of the example.
 */
import { createServer } from "node:http";

/**
 * @param answer - `(promptText) => reply text` (function)
 * @returns `{url, requests, close}` where `requests` holds the parsed bodies received (object)
 */
export async function startScriptedModel(answer) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      requests.push(body);
      const prompt = (body.messages ?? []).map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
      const reply = answer(prompt);
      const base = { id: "scripted-1", object: "chat.completion", created: 0, model: body.model ?? "scripted" };
      const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }], usage }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}
