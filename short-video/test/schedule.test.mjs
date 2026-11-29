import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describeSlot, nextSlot, parseSchedule, slotsBetween, zonedTimeToEpoch } from "../lib/schedule.mjs";
import { dueEvents } from "../operations/schedule.mjs";
import { AS_NODE, AS_TOOL, createRunner, withFolder } from "./helpers.mjs";

const HOUR = 3600000;

test("slots are parsed case-insensitively; daily means every day; bad ones are named", () => {
  const schedule = parseSchedule({ timezone: "Asia/Jakarta", slots: ["Mon 19:00", "daily 07:30"] });
  assert.deepEqual(schedule.slots.map((slot) => [slot.days.length, slot.hour, slot.minute, slot.text]), [[1, 19, 0, "mon 19:00"], [7, 7, 30, "daily 07:30"]]);
  assert.equal(schedule.enabled, true);
  assert.throws(() => parseSchedule({ slots: ["mon 7pm"] }), /"mon 7pm"/);
  assert.throws(() => parseSchedule({ slots: ["mon 24:00"] }), /24-hour/);
  assert.throws(() => parseSchedule({ timezone: "Mars/Base", slots: ["mon 10:00"] }), /time zone/);
  assert.throws(() => parseSchedule({ slots: [] }), /1 to 50/);
  assert.throws(() => parseSchedule({ slots: ["mon 10:00"], every: 2 }), /unknown field `every`/);
});

test("Jakarta (UTC+7, no DST): Monday 19:00 is 12:00 UTC", () => {
  const schedule = parseSchedule({ timezone: "Asia/Jakarta", slots: ["mon 19:00"] });
  // Sunday 2026-11-29 12:00 UTC
  assert.equal(new Date(nextSlot(schedule, Date.parse("2026-11-29T12:00:00Z"))).toISOString(), "2026-11-30T12:00:00.000Z");
  // Exactly at the slot, the next one is a week later.
  assert.equal(new Date(nextSlot(schedule, Date.parse("2026-11-30T12:00:00Z"))).toISOString(), "2026-12-07T12:00:00.000Z");
  assert.equal(describeSlot(Date.parse("2026-11-30T12:00:00Z"), "Asia/Jakarta"), "Mon 2026-11-30 19:00 (Asia/Jakarta)");
});

test("New York across the DST change keeps the wall-clock time", () => {
  // DST ends on 2026-11-01: 10:00 EDT before (14:00 UTC), 10:00 EST after (15:00 UTC).
  assert.equal(new Date(zonedTimeToEpoch({ year: 2026, month: 10, day: 31, hour: 10, minute: 0 }, "America/New_York")).toISOString(), "2026-10-31T14:00:00.000Z");
  assert.equal(new Date(zonedTimeToEpoch({ year: 2026, month: 11, day: 7, hour: 10, minute: 0 }, "America/New_York")).toISOString(), "2026-11-07T15:00:00.000Z");
  const schedule = parseSchedule({ timezone: "America/New_York", slots: ["sat 10:00"] });
  assert.deepEqual(slotsBetween(schedule, Date.parse("2026-10-30T00:00:00Z"), Date.parse("2026-11-08T00:00:00Z")).map((ms) => new Date(ms).toISOString()), ["2026-10-31T14:00:00.000Z", "2026-11-07T15:00:00.000Z"]);
});

test("a paused schedule has no next slot", () => {
  assert.equal(nextSlot(parseSchedule({ slots: ["daily 10:00"], enabled: false }), Date.now()), null);
});

test("due events are ordered across niches, at most 20, and the cursor stops at the last one reported", () => {
  const daily = { id: "a", schedule: parseSchedule({ timezone: "UTC", slots: ["daily 10:00"] }) };
  const weekly = { id: "b", schedule: parseSchedule({ timezone: "UTC", slots: ["tue 09:00"] }) };
  const { events, reportedUntil } = dueEvents([daily, weekly], Date.parse("2026-12-01T00:00:00Z"), Date.parse("2026-12-02T12:00:00Z"));
  assert.deepEqual(events.map((event) => [event.niche, event.slot_at, event.topic]), [["b", "2026-12-01T09:00:00.000Z", ""], ["a", "2026-12-01T10:00:00.000Z", ""], ["a", "2026-12-02T10:00:00.000Z", ""]]);
  assert.equal(reportedUntil, Date.parse("2026-12-02T12:00:00Z"));
  const many = dueEvents([daily], Date.parse("2026-11-01T00:00:00Z"), Date.parse("2026-12-01T00:00:00Z"));
  assert.equal(many.events.length, 20);
  assert.equal(many.reportedUntil, Date.parse(many.events[19].slot_at));
});

test("wait_for_post_time fires the owner's niche at its slot, never a preset, and is node only", async () => {
  await withFolder(async (folder) => {
    await writeFile(join(folder, "kopi.json"), JSON.stringify({ id: "kopi", name: "Kopi", topic: "Kopi", schedule: { timezone: "UTC", slots: ["daily 10:00"] } }));
    let clock = Date.parse("2026-12-01T09:59:00Z");
    const sleeps = [];
    const runOperation = createRunner({ SHORT_VIDEO_NICHES_DIR: folder }, { now: () => clock, sleep: async (milliseconds) => { sleeps.push(milliseconds); clock += milliseconds; } });
    const first = await runOperation("wait_for_post_time", { timeout_seconds: 240 }, AS_NODE);
    assert.deepEqual(first.data.events.map((event) => [event.niche, event.slot_at, event.slot_text]), [["kopi", "2026-12-01T10:00:00.000Z", "Tue 2026-12-01 10:00 (UTC)"]]);
    assert.deepEqual(sleeps, [60500]);
    // The next call with the cursor does not fire the same slot again; it times out with no event.
    const second = await runOperation("wait_for_post_time", { cursor: first.data.cursor, timeout_seconds: 60 }, AS_NODE);
    assert.deepEqual(second.data.events, []);
    await assert.rejects(runOperation("wait_for_post_time", {}, AS_TOOL), /Unknown operation/);
    await assert.rejects(runOperation("wait_for_post_time", { cursor: "mn1.xyz" }, AS_NODE), /not a short-video cursor/);
  });
});

test("wait_for_post_time without a niche folder waits and returns no events", async () => {
  let clock = 0;
  const runOperation = createRunner({}, { now: () => clock, sleep: async (milliseconds) => { clock += milliseconds; } });
  const result = await runOperation("wait_for_post_time", { timeout_seconds: 5 }, AS_NODE);
  assert.deepEqual(result.data.events, []);
  assert.ok(clock >= 5000 && clock < 5000 + HOUR);
});
