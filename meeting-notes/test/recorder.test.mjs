import { test } from "node:test";
import assert from "node:assert/strict";
import { startSupervisor, SUPERVISOR_PATH, trackArguments } from "../lib/recorder.mjs";

test("pw-record arguments: 16 kHz mono 16-bit, the system track captures the sink monitor", () => {
  const mic = trackArguments("mic", "/m/mic.wav");
  const system = trackArguments("system", "/m/system.wav");
  assert.deepEqual(mic.slice(2), ["--rate", "16000", "--channels", "1", "--format", "s16", "/m/mic.wav"]);
  assert.match(mic[1], /node\.name=graphrt-meeting/);
  assert.doesNotMatch(mic[1], /capture\.sink/);
  assert.match(system[1], /stream\.capture\.sink=true/);
});

test("the supervisor starts detached, without the plugin's stdio, and its payload carries no environment secrets", () => {
  const calls = [];
  const fakeSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { pid: 4242, unref() {} };
  };
  const pid = startSupervisor({ folder: "/m/x", meetingsDirectory: "/m", meetingId: "20261126-090000-abcdef", autoStopSeconds: 30, environment: { PATH: "/bin" } }, fakeSpawn);
  assert.equal(pid, 4242);
  assert.equal(calls[0].args[0], SUPERVISOR_PATH);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.stdio, "ignore");
  const payload = JSON.parse(Buffer.from(calls[0].args[1], "base64url").toString("utf8"));
  assert.deepEqual(Object.keys(payload).sort(), ["autoStopSeconds", "folder", "meetingId", "meetingsDirectory"]);
});
