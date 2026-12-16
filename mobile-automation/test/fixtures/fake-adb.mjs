#!/usr/bin/env node
// A stand-in for `adb` in the end-to-end test: answers the few commands the plugin sends and, for `logcat`, streams
// the lines that appear in `fake-events.log` of the plugin's state folder (the fake Appium server appends one when a tap
// arrives). graphrt gives a plugin only the variables of its manifest, so the state folder is the shared place.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const stateDirectory = process.env.MOBILE_AUTOMATION_STATE_DIR;

const args = process.argv.slice(2);
if (stateDirectory) mkdirSync(stateDirectory, { recursive: true });
if (stateDirectory) appendFileSync(join(stateDirectory, "fake-adb.log"), `${JSON.stringify(args)}\n`);
const rest = args[0] === "-s" ? args.slice(2) : args;
if (rest[0] === "devices") {
  process.stdout.write("List of devices attached\nemulator-5554          device product:sdk model:Pixel_6 device:emu64 transport_id:1\n");
} else if (rest[0] === "install") {
  process.stdout.write("Performing Streamed Install\nSuccess\n");
} else if (rest[0] === "logcat" && rest[1] === "-v") {
  const file = stateDirectory ? join(stateDirectory, "fake-events.log") : null;
  let offset = 0;
  setInterval(() => {
    if (!file || !existsSync(file)) return;
    const size = statSync(file).size;
    if (size > offset) {
      process.stdout.write(readFileSync(file).subarray(offset, size));
      offset = size;
    }
  }, 50);
} else if (rest[0] === "shell" && rest[1] === "am") {
  process.stdout.write("Starting: Intent { act=android.intent.action.VIEW }\nStatus: ok\n");
}
