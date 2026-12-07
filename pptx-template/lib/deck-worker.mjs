/**
 * Child process entry for filling or reading a deck: runs one task received over IPC and replies `{ok, result}` or
 * `{ok: false, error: {kind, message}}`, then exits. Unzipping and XML parsing live here, so a hostile file
 * can only exhaust a process the plugin kills (see isolated-task.mjs), never the plugin itself.
 */
import { fillDeck } from "./fill-deck.mjs";
import { readDeck } from "./read-deck.mjs";
import { operationFailed } from "./errors.mjs";

const DECK_TASKS = {
  fill: ({ bytes, map, values, reportUnchanged }) => fillDeck({ bytes: Buffer.from(bytes), map, values, reportUnchanged }),
  read: ({ bytes, map, values }) => readDeck({ bytes: Buffer.from(bytes), map, values }),
};

process.once("message", async ({ task, payload }) => {
  try {
    const runTask = DECK_TASKS[task];
    if (!runTask) throw operationFailed(`Unknown deck task ${task}`);
    const result = await runTask(payload);
    process.send({ ok: true, result }, () => process.exit(0));
  } catch (taskError) {
    process.send({ ok: false, error: { kind: taskError.kind ?? "plugin_error", message: taskError.message ?? String(taskError) } }, () => process.exit(0));
  }
});
