import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { startVirtualDisplay } from "../lib/virtual-display.mjs";

function fakeXvfb() {
  const server = new EventEmitter();
  server.stderr = new EventEmitter();
  server.stdio = [null, null, server.stderr, new EventEmitter()];
  server.exitCode = null;
  server.signalCode = null;
  server.signals = [];
  server.kill = (signal) => {
    server.signals.push(signal);
    if (signal === "SIGTERM" || signal === "SIGKILL") queueMicrotask(() => { server.signalCode = signal; server.emit("close", null, signal); });
    return true;
  };
  return { server, spawn: (command, args, options) => { server.spawned = { command, args, options }; return server; } };
}

test("starts Xvfb on a free display it reports, with no network socket, and stops it with SIGTERM", async () => {
  const { server, spawn } = fakeXvfb();
  const starting = startVirtualDisplay({ xvfbCommand: "Xvfb", spawn });
  server.stdio[3].emit("data", Buffer.from("10"));
  server.stdio[3].emit("data", Buffer.from("1\n"));
  const display = await starting;
  assert.equal(display.display, ":101");
  assert.deepEqual(server.spawned.args, ["-displayfd", "3", "-screen", "0", "256x256x24", "-nolisten", "tcp"]);
  assert.equal(server.spawned.options.shell, false);
  await display.stop();
  assert.deepEqual(server.signals, ["SIGTERM"]);
});

test("a missing Xvfb is setup_required with the fix", async () => {
  const { server, spawn } = fakeXvfb();
  const starting = startVirtualDisplay({ xvfbCommand: "/nope/Xvfb", spawn });
  server.emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" }));
  await assert.rejects(starting, { kind: "setup_required", message: /Xvfb could not be started \(\/nope\/Xvfb: ENOENT\).*apt install xvfb.*THREE_RENDER_DISPLAY=inherit/ });
});

test("Xvfb exiting early reports its message; a silent Xvfb is killed after the start timeout; odd output is refused", async () => {
  const early = fakeXvfb();
  const earlyStart = startVirtualDisplay({ xvfbCommand: "Xvfb", spawn: early.spawn });
  early.server.stderr.emit("data", Buffer.from("Fatal server error: no screens\n"));
  early.server.emit("close", 1, null);
  await assert.rejects(earlyStart, { kind: "plugin_error", message: /Xvfb exited \(code 1\).*no screens/ });

  const silent = fakeXvfb();
  await assert.rejects(startVirtualDisplay({ xvfbCommand: "Xvfb", spawn: silent.spawn, startTimeoutMs: 20 }), { kind: "plugin_error", message: /did not report a display within 20 ms/ });
  assert.deepEqual(silent.server.signals, ["SIGKILL"]);

  const odd = fakeXvfb();
  const oddStart = startVirtualDisplay({ xvfbCommand: "Xvfb", spawn: odd.spawn });
  odd.server.stdio[3].emit("data", Buffer.from("not a number\n"));
  await assert.rejects(oddStart, { kind: "plugin_error", message: /unexpected display/ });
});
