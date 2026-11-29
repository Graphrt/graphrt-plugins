/**
 * wait_for_post_time: the watch of the `post_time` trigger. graphrt Desktop calls it again and again; it waits
 * until a posting slot of one of the owner's niches (SHORT_VIDEO_NICHES_DIR, never a preset) has come, then
 * returns one event per slot: `{niche, slot_at, slot_text, topic}`. The run it starts still asks the owner before
 * anything is made or posted.
 *
 * The cursor holds the moment up to which slots were reported. Without a cursor the watch starts now, so slots
 * that passed while nothing was watching are not all fired at once; slots more than a day late are dropped too.
 */
import { invalidInput } from "../lib/errors.mjs";
import { describeSlot, slotsBetween } from "../lib/schedule.mjs";

export const MAX_WAIT_SECONDS = 280;
const CURSOR_PREFIX = "sv1.";
const MAX_LATE_MS = 24 * 60 * 60 * 1000;
const MAX_EVENTS = 20;

const waitForPostTimeOperation = {
  name: "wait_for_post_time",
  title: "Posting time",
  description: "Watch of the post_time trigger",
  nodeOnly: true,
  parameters: {
    type: "object",
    properties: {
      cursor: { type: "string", maxLength: 200 },
      timeout_seconds: { type: "integer", minimum: 1, maximum: MAX_WAIT_SECONDS, default: 240 },
    },
  },
  run: async ({ client, args, signal }) => {
    const startedAt = client.now();
    const since = Math.max(args.cursor ? decodeCursor(args.cursor) : startedAt, startedAt - MAX_LATE_MS);
    const deadline = startedAt + args.timeout_seconds * 1000;
    const niches = client.niches.ownerDirectory ? (await client.niches.list()).filter((niche) => niche.origin === "owner" && !niche.problem && niche.schedule?.enabled) : [];
    for (;;) {
      const now = client.now();
      const { events, reportedUntil } = dueEvents(niches, since, now);
      if (events.length > 0 || now >= deadline) return { data: { events, cursor: encodeCursor(reportedUntil) } };
      const nextDue = Math.min(...niches.map((niche) => slotsBetween(niche.schedule, now, deadline)[0] ?? deadline), deadline);
      await client.sleep(Math.max(1000, Math.min(nextDue - now + 500, deadline - now)), signal);
    }
  },
};

/**
 * The slots in `(sinceMs, nowMs]` of every niche, oldest first.
 *
 * @param niches - Niches with a schedule (Array<object>)
 * @param sinceMs - Exclusive start (number)
 * @param nowMs - Inclusive end (number)
 * @returns `{events, reportedUntil}`: at most 20 events `{niche, slot_at, slot_text, topic}` and the moment up to
 *   which slots are reported (nowMs, or the last reported slot when there were more) (object)
 */
export function dueEvents(niches, sinceMs, nowMs) {
  const due = niches.flatMap((niche) => slotsBetween(niche.schedule, sinceMs, nowMs).map((slotMs) => ({
    niche: niche.id, slot_at: new Date(slotMs).toISOString(), slot_text: describeSlot(slotMs, niche.schedule.timezone), topic: "", slotMs,
  }))).sort((left, right) => left.slotMs - right.slotMs);
  const reported = due.slice(0, MAX_EVENTS);
  const reportedUntil = due.length > MAX_EVENTS ? reported[reported.length - 1].slotMs : nowMs;
  return { events: reported.map(({ slotMs, ...event }) => event), reportedUntil };
}

function encodeCursor(epochMs) {
  return `${CURSOR_PREFIX}${Math.floor(epochMs)}`;
}

function decodeCursor(cursor) {
  const value = cursor.startsWith(CURSOR_PREFIX) ? Number(cursor.slice(CURSOR_PREFIX.length)) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 0) throw invalidInput("`cursor` is not a short-video cursor");
  return value;
}

export const scheduleOperations = [waitForPostTimeOperation];
