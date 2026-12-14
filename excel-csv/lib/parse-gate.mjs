/**
 * Lets only a few table parses run at once in this plugin process.
 *
 * Every parse is a child process that can take hundreds of MB (a 3 MB workbook
 * with one 26 MB sheet needs about 280 MB in exceljs, whatever sheet is asked
 * for). The host may run several `read` steps of one workflow at once; on a
 * shared machine that adds up to more than the host allows and it stops
 * everything the user has running. Parses beyond the limit wait their turn, in
 * order, and a cancelled call leaves the queue without ever starting a child.
 */
import { cancelled } from "./errors.mjs";

/**
 * Creates a gate: `run(limit, task, {signal, displayName})` starts `task` once fewer than `limit` tasks run.
 *
 * @returns `{run}` (object)
 */
export function createParseGate() {
  let running = 0;
  const waiting = [];

  const startNext = (limit) => {
    while (running < limit && waiting.length > 0) waiting.shift().start();
  };

  const run = (limit, task, { signal, displayName = "Table parsing" } = {}) => {
    if (signal?.aborted) return Promise.reject(cancelled(displayName));
    return new Promise((resolvePromise, rejectPromise) => {
      const entry = {
        start: () => {
          signal?.removeEventListener("abort", onAbort);
          running += 1;
          Promise.resolve()
            .then(task)
            .then(resolvePromise, rejectPromise)
            .finally(() => {
              running -= 1;
              startNext(limit);
            });
        },
      };
      const onAbort = () => {
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        rejectPromise(cancelled(displayName));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(entry);
      startNext(limit);
    });
  };
  return { run };
}
