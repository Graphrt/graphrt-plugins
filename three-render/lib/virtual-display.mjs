/**
 * A private X server for one render (Linux). headless-gl draws through the system's OpenGL, which on Linux needs
 * a display even when nothing is shown; a server has none, so the plugin starts its own `Xvfb` (no network socket,
 * a tiny screen) and stops it afterwards. `-displayfd` makes Xvfb pick a free display number and report it, so
 * two renders at once never collide, and a crashed render leaves no lock behind that blocks the next one.
 */
import { spawn as defaultSpawn } from "node:child_process";
import { operationFailed, setupRequired } from "./errors.mjs";

const START_TIMEOUT_MS = 10000;
const STOP_GRACE_MS = 3000;
export const XVFB_SETUP_HINT = "Install Xvfb (e.g. `apt install xvfb`), or set THREE_RENDER_XVFB_BINARY to its absolute path, or set THREE_RENDER_DISPLAY=inherit to draw on the display of the current session.";

/**
 * Starts Xvfb and waits for its display number.
 *
 * @param options - `{xvfbCommand, spawn, startTimeoutMs}`; `spawn` is a test override (object)
 * @returns `{display, stop}`: `display` is like `:101`, `stop()` ends the server (object)
 * @throws PluginError kind `setup_required` - When Xvfb is not installed
 * @throws PluginError kind `operation_failed` - When Xvfb exits or stays silent
 */
export function startVirtualDisplay({ xvfbCommand, spawn = defaultSpawn, startTimeoutMs = START_TIMEOUT_MS }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = spawn(xvfbCommand, ["-displayfd", "3", "-screen", "0", "256x256x24", "-nolisten", "tcp"], { shell: false, stdio: ["ignore", "ignore", "pipe", "pipe"] });
    let stderrText = "";
    let reportedNumber = "";
    let isSettled = false;
    const closed = new Promise((resolveClosed) => server.once("close", resolveClosed));
    const stop = async () => {
      if (server.exitCode === null && server.signalCode === null) server.kill("SIGTERM");
      const graceTimer = setTimeout(() => server.kill("SIGKILL"), STOP_GRACE_MS);
      try {
        await closed;
      } finally {
        clearTimeout(graceTimer);
      }
    };
    const settle = (settleWith, value) => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(startTimer);
      settleWith(value);
    };
    const startTimer = setTimeout(() => {
      server.kill("SIGKILL");
      settle(rejectPromise, operationFailed(`Xvfb did not report a display within ${startTimeoutMs} ms`));
    }, startTimeoutMs);
    server.stderr.on("data", (chunk) => { stderrText = `${stderrText}${chunk}`.slice(-2000); });
    server.stdio[3].on("data", (chunk) => {
      reportedNumber += chunk.toString("utf8");
      if (reportedNumber.includes("\n")) {
        const displayNumber = reportedNumber.trim();
        if (/^\d{1,6}$/.test(displayNumber)) settle(resolvePromise, { display: `:${displayNumber}`, stop });
        else settle(rejectPromise, operationFailed("Xvfb reported an unexpected display"));
      }
    });
    server.once("error", (spawnError) => {
      const isMissing = spawnError?.code === "ENOENT" || spawnError?.code === "EACCES";
      settle(rejectPromise, isMissing ? setupRequired(`Xvfb could not be started (${xvfbCommand}: ${spawnError.code}). ${XVFB_SETUP_HINT}`) : operationFailed(`Xvfb could not be started: ${spawnError.message}`));
    });
    server.once("close", (code) => settle(rejectPromise, operationFailed(`Xvfb exited (code ${code}) before it was ready: ${stderrText.trim()}`)));
  });
}
