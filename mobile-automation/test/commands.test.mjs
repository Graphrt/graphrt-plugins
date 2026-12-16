import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as commands from "../lib/commands.mjs";
import { ALLOWED_PROGRAMS, createLineSplitter, createProcessRunner } from "../lib/process-runner.mjs";
import { createFakeSpawn } from "./helpers.mjs";

const SERIAL = "emulator-5554";
const UDID = "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB";

describe("command builders", () => {
  const built = [
    commands.adbDevicesCommand(), commands.adbStateCommand(SERIAL), commands.adbInstallCommand(SERIAL, "/b/app.apk"),
    commands.adbSetPropertyCommand(SERIAL, "debug.firebase.analytics.app", "com.example.shop"), commands.adbDeeplinkCommand(SERIAL, "myapp://p/1", "com.example.shop"),
    commands.adbForceStopCommand(SERIAL, "com.example.shop"), commands.adbLogcatClearCommand(SERIAL), commands.adbLogcatStreamCommand(SERIAL),
    commands.simctlListCommand(), commands.simctlOpenUrlCommand(UDID, "myapp://p/1"), commands.simctlTerminateCommand(UDID, "com.example.shop"), commands.simctlLogStreamCommand(UDID),
    commands.appiumVersionCommand(), commands.appiumDriversCommand(), commands.appiumServerCommand(4723),
  ];

  test("every command a builder makes passes the allowlist and uses only adb, appium or xcrun with plain string arguments", () => {
    assert.deepEqual([...ALLOWED_PROGRAMS], ["adb", "appium", "xcrun"]);
    for (const command of built) {
      assert.doesNotThrow(() => commands.assertAllowedCommand(command), JSON.stringify(command));
      assert.ok(ALLOWED_PROGRAMS.includes(command.program));
      assert.ok(command.args.every((argument) => typeof argument === "string"));
    }
  });

  test("the allowlist refuses what no builder makes: other programs, other subcommands, other device shell commands", () => {
    const refused = [
      { program: "sh", args: ["-c", "id"] },
      { program: "adb", args: ["-s", SERIAL, "push", "a", "b"] },
      { program: "adb", args: ["-s", SERIAL, "uninstall", "com.example.shop"] },
      { program: "adb", args: ["-s", SERIAL, "shell", "rm", "-rf", "/sdcard"] },
      { program: "adb", args: ["-s", SERIAL, "shell", "pm", "clear", "com.example.shop"] },
      { program: "adb", args: ["-s", SERIAL, "shell", "am", "broadcast", "-a", "x"] },
      { program: "adb", args: ["reboot"] },
      { program: "xcrun", args: ["simctl", "erase", UDID] },
      { program: "xcrun", args: ["simctl", "spawn", UDID, "sh"] },
      { program: "xcrun", args: ["xcodebuild"] },
      { program: "appium", args: ["plugin", "install", "x"] },
    ];
    for (const command of refused) assert.throws(() => commands.assertAllowedCommand(command), (error) => error.kind === "invalid_input", JSON.stringify(command));
  });

  test("a value that is not a serial, a UDID or an app id never gets into an argument array", () => {
    for (const serial of ["-s", "a b", "x;reboot", "", "a".repeat(80), "--help"]) assert.throws(() => commands.adbStateCommand(serial), /device/, serial);
    assert.throws(() => commands.adbForceStopCommand(SERIAL, "com.example; reboot"), /app_id/);
    assert.throws(() => commands.adbSetPropertyCommand(SERIAL, "a b", "x"), /property/);
    assert.throws(() => commands.adbSetPropertyCommand(SERIAL, "debug.x", "a;b"), /property/);
    assert.throws(() => commands.simctlTerminateCommand("not-a-udid", "com.example.shop"), /UDID/);
    assert.throws(() => commands.appiumServerCommand(80), /port/);
  });

  test("a deep link goes to the device shell in single quotes and a quote or control character is refused there", () => {
    const { args } = commands.adbDeeplinkCommand(SERIAL, "myapp://p?a=1&b=$(id);x", "com.example.shop");
    assert.equal(args.at(-2), "'myapp://p?a=1&b=$(id);x'");
    assert.throws(() => commands.quoteForDeviceShell("it's"), /quote/);
    assert.throws(() => commands.quoteForDeviceShell("a\nb"), /quote/);
    assert.throws(() => commands.adbDeeplinkCommand(SERIAL, "myapp://x'y", "com.example.shop"), /deep link/);
  });

  test("logcat is limited to the Firebase tags and the iOS log stream to Firebase's own messages", () => {
    assert.deepEqual(commands.adbLogcatStreamCommand(SERIAL).args.slice(-3), ["-s", "FA:V", "FA-SVC:V"]);
    assert.ok(commands.simctlLogStreamCommand(UDID).args.includes(commands.IOS_LOG_PREDICATE));
  });
});

describe("process runner", () => {
  const executables = { adb: "/sdk/adb", appium: "appium", xcrun: "xcrun" };

  test("starts only the three programs, by the configured path, with an array and no shell", async () => {
    const fake = createFakeSpawn(() => ({ stdout: "ok" }));
    const runner = createProcessRunner(executables, { spawn: fake.spawn });
    const done = await runner.run("adb", ["devices"]);
    assert.equal(done.stdout, "ok");
    assert.equal(fake.calls[0].command, "/sdk/adb");
    assert.deepEqual(fake.calls[0].args, ["devices"]);
    assert.equal(fake.calls[0].options.shell, false);
    for (const program of ["sh", "node", "/bin/adb", "adb "]) assert.throws(() => runner.run(program, []), /not allowed/);
    assert.throws(() => runner.run("adb", "devices -l"), /array/);
    assert.throws(() => runner.run("adb", ["a\0b"]), /array/);
    assert.equal(fake.calls.length, 1);
  });

  test("a program that is not installed is setup_required with a hint, for run and for stream", async () => {
    const fake = createFakeSpawn(() => ({ error: "ENOENT" }));
    const runner = createProcessRunner(executables, { spawn: fake.spawn });
    const error = await runner.run("xcrun", ["simctl", "list"]).catch((caught) => caught);
    assert.equal(error.kind, "setup_required");
    assert.match(error.message, /macOS/);
    const exited = await new Promise((resolvePromise) => runner.stream("adb", ["logcat"], { onLine: () => {}, onExit: (code, signal, message) => resolvePromise(message) }));
    assert.match(exited, /adb could not be started/);
  });

  test("a run that takes too long is killed with timeout; a cancelled one with cancelled", async () => {
    const hanging = () => ({ stream: true });
    const fake = createFakeSpawn(hanging);
    const runner = createProcessRunner(executables, { spawn: fake.spawn });
    assert.equal((await runner.run("adb", ["devices"], { timeoutMs: 20 }).catch((caught) => caught)).kind, "timeout");
    const controller = new AbortController();
    const pending = runner.run("adb", ["devices"], { signal: controller.signal }).catch((caught) => caught);
    controller.abort();
    assert.equal((await pending).kind, "cancelled");
    assert.equal(fake.streams.every((entry) => entry.child.signalCode === "SIGKILL"), true);
  });

  test("output over the cap stops the program and says so", async () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => setImmediate(() => { child.signalCode = "SIGKILL"; child.emit("close", null, "SIGKILL"); });
    const runner = createProcessRunner(executables, { spawn: () => child });
    const pending = runner.run("adb", ["logcat", "-d"], { maxStdoutBytes: 10 });
    child.stdout.write("0123456789ABCDEF");
    assert.equal((await pending).stdoutTruncated, true);
  });

  test("lines are cut at newlines across chunks, a CR is dropped and a long line is capped", () => {
    const lines = [];
    const split = createLineSplitter((line) => lines.push(line));
    split(Buffer.from("one\r\ntw"));
    split(Buffer.from("o\nthree"));
    split(Buffer.from("\n"));
    split(Buffer.from(`${"x".repeat(30000)}\n`));
    assert.deepEqual(lines.slice(0, 3), ["one", "two", "three"]);
    assert.equal(lines[3].length, 20000);
  });
});
