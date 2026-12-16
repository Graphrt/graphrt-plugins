/**
 * The only place that starts a program. Only `adb`, `appium` and `xcrun` can be started; the program is given by NAME
 * (the path comes from the settings), the arguments are an array and there is never a shell. A run has a timeout,
 * cancel support and output caps; a stream is a long-lived program (logcat, log stream, an Appium server) whose
 * output is cut into lines.
 */
import { spawn as defaultSpawn } from "node:child_process";
import { cancelled, invalidInput, operationFailed, setupRequired, timedOut } from "./errors.mjs";

export const ALLOWED_PROGRAMS = Object.freeze(["adb", "appium", "xcrun"]);
const MAX_STDERR_BYTES = 16384;
const MAX_LINE_CHARS = 20000;
const MAX_ARGUMENT_CHARS = 2100;

const SETUP_HINTS = {
  adb: "Install the Android SDK platform-tools and put adb on PATH, or set MOBILE_AUTOMATION_ADB_BINARY to its absolute path.",
  appium: "Install Appium (`npm install -g appium`, then `appium driver install uiautomator2` / `xcuitest`) or set MOBILE_AUTOMATION_APPIUM_BINARY to its absolute path.",
  xcrun: "xcrun comes with Xcode command line tools on macOS (`xcode-select --install`); iOS is not available on other systems.",
};

/**
 * Creates the runner bound to the configured program paths.
 *
 * @param executables - `{adb, appium, xcrun}` command or absolute path (object)
 * @param dependencies - `{spawn}` override for tests (object, optional)
 * @returns `{run(program, args, options), stream(program, args, handlers)}` (object)
 */
export function createProcessRunner(executables, { spawn = defaultSpawn } = {}) {
  const resolveCommand = (program, args) => {
    if (!ALLOWED_PROGRAMS.includes(program)) throw invalidInput(`Program ${JSON.stringify(program)} is not allowed; only ${ALLOWED_PROGRAMS.join(", ")} can be started`);
    if (!Array.isArray(args) || args.some((argument) => typeof argument !== "string" || argument.includes("\0") || argument.length > MAX_ARGUMENT_CHARS)) {
      throw invalidInput(`The arguments for ${program} must be an array of short text without NUL characters`);
    }
    return executables[program] ?? program;
  };
  return {
    /**
     * Runs a program to completion.
     *
     * @param program - `adb`, `appium` or `xcrun` (string)
     * @param args - Argument array (string[])
     * @param options - `{timeoutMs, signal, maxStdoutBytes}` (object)
     * @returns `{exitCode, signalCode, stdout, stderr, stdoutTruncated}` (Promise<object>)
     */
    run(program, args, { timeoutMs = 30000, signal, maxStdoutBytes = 1024 * 1024 } = {}) {
      const command = resolveCommand(program, args);
      if (signal?.aborted) return Promise.reject(cancelled(program));
      return runToCompletion(spawn, { program, command, args, timeoutMs, signal, maxStdoutBytes });
    },
    /**
     * Starts a long-lived program; each output line goes to `onLine`.
     *
     * @param program - `adb`, `appium` or `xcrun` (string)
     * @param args - Argument array (string[])
     * @param handlers - `{onLine(line, channel), onExit(exitCode, signalCode, stderrTail)}` (object)
     * @returns `{stop(), isRunning()}` (object)
     * A program that cannot be started (not installed) ends the stream at once: `onExit(null, null, message)`.
     */
    stream(program, args, { onLine, onExit = () => {} }) {
      const command = resolveCommand(program, args);
      return startStream(spawn, { program, command, args, onLine, onExit });
    },
  };
}

function runToCompletion(spawn, { program, command, args, timeoutMs, signal, maxStdoutBytes }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrText = "";
    let isSettled = false;
    const finish = (settle, value) => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      killChild(child);
      settle(value);
    };
    const onAbort = () => finish(rejectPromise, cancelled(program));
    const timer = setTimeout(() => finish(rejectPromise, timedOut(program, timeoutMs)), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      if (stdoutTruncated) return;
      const room = maxStdoutBytes - stdoutBytes;
      stdoutChunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      stdoutBytes += Math.min(chunk.length, room);
      if (chunk.length > room) {
        stdoutTruncated = true;
        killChild(child);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrText = `${stderrText}${chunk.toString("utf8")}`.slice(-MAX_STDERR_BYTES);
    });
    child.once("error", (spawnError) => finish(rejectPromise, describeSpawnError(spawnError, program, command)));
    child.once("close", (exitCode, signalCode) => finish(resolvePromise, { exitCode, signalCode, stdout: Buffer.concat(stdoutChunks).toString("utf8"), stderr: stderrText.trim(), stdoutTruncated }));
  });
}

function startStream(spawn, { program, command, args, onLine, onExit }) {
  const child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stderrTail = "";
  let hasEnded = false;
  child.once("error", (spawnError) => {
    if (hasEnded) return;
    hasEnded = true;
    stderrTail = describeSpawnError(spawnError, program, command).message;
    onExit(null, null, stderrTail);
  });
  child.stdout.on("data", createLineSplitter((line) => onLine(line, "stdout")));
  child.stderr.on("data", (chunk) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-MAX_STDERR_BYTES);
  });
  child.once("close", (exitCode, signalCode) => {
    if (hasEnded) return;
    hasEnded = true;
    onExit(exitCode, signalCode, stderrTail.trim());
  });
  return {
    stop: () => killChild(child),
    isRunning: () => !hasEnded && child.exitCode === null && child.signalCode === null,
  };
}

/**
 * Cuts chunks of bytes into lines (a line ends at \n; \r is dropped); a line longer than the cap is cut.
 *
 * @param onLine - Called with each complete line (function)
 * @returns `(chunk) => void` (function)
 */
export function createLineSplitter(onLine) {
  let pending = "";
  return (chunk) => {
    pending += chunk.toString("utf8");
    let newlineIndex = pending.indexOf("\n");
    while (newlineIndex !== -1) {
      onLine(pending.slice(0, newlineIndex).replace(/\r$/, "").slice(0, MAX_LINE_CHARS));
      pending = pending.slice(newlineIndex + 1);
      newlineIndex = pending.indexOf("\n");
    }
    if (pending.length > MAX_LINE_CHARS) pending = pending.slice(-MAX_LINE_CHARS);
  };
}

function killChild(child) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

function describeSpawnError(spawnError, program, command) {
  if (spawnError?.code === "ENOENT" || spawnError?.code === "EACCES") {
    return setupRequired(`${program} could not be started (${command}: ${spawnError.code}). ${SETUP_HINTS[program]}`);
  }
  return operationFailed(`${program} could not be started: ${spawnError.message}`);
}
