// graphrt plugin `business-templates`: starter prompts only, no operations. Never console.log: stdout carries the
// plugin protocol. The host starts a process plugin only when one of its nodes runs, and this plugin has none,
// so this file exists to answer the handshake and to be pinned in the release like every other entrypoint.
import { createInterface } from "node:readline";

const PROTOCOL_VERSION = 1;
const PLUGIN_NAME = "business-templates";
const METHOD_NOT_FOUND = -32601;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  if (request?.method === "shutdown") process.exit(0);
  if (request?.id === undefined || request?.id === null) return;
  if (request.method === "initialize") {
    send({ id: request.id, result: { protocol_version: PROTOCOL_VERSION, name: PLUGIN_NAME } });
    return;
  }
  send({ id: request.id, error: { code: METHOD_NOT_FOUND, message: `method \`${request.method}\` not found` } });
});
