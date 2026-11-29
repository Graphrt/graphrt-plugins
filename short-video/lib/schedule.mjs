/**
 * Posting schedules: weekly slots in a time zone, e.g.
 *   { "timezone": "Asia/Jakarta", "slots": ["mon 19:00", "thu 19:00", "daily 12:00"] }
 * and the arithmetic the `post_time` trigger needs (the next slot after a moment, the slots in a window).
 */

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const SLOT_PATTERN = /^(sun|mon|tue|wed|thu|fri|sat|daily)\s+([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_SLOTS = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Checks a schedule.
 *
 * @param raw - `{timezone, slots, enabled?}` (any)
 * @returns `{timezone, slots: [{days: number[], hour, minute, text}], enabled}` (object)
 * @throws Error - With a message naming the problem (the caller wraps it)
 */
export function parseSchedule(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("`schedule` must be an object with `timezone` and `slots`");
  for (const key of Object.keys(raw)) if (!["timezone", "slots", "enabled"].includes(key)) throw new Error(`\`schedule\`: unknown field \`${key}\``);
  const timezone = raw.timezone ?? "Asia/Jakarta";
  if (!isTimeZone(timezone)) throw new Error("`schedule.timezone` must be an IANA time zone such as Asia/Jakarta");
  if (!Array.isArray(raw.slots) || raw.slots.length === 0 || raw.slots.length > MAX_SLOTS) throw new Error(`\`schedule.slots\` must list 1 to ${MAX_SLOTS} times like "mon 19:00" or "daily 12:00"`);
  const slots = raw.slots.map((slotText) => {
    const match = typeof slotText === "string" ? SLOT_PATTERN.exec(slotText.trim().toLowerCase()) : null;
    if (!match) throw new Error(`\`schedule.slots\`: ${JSON.stringify(slotText)} is not like "mon 19:00" or "daily 12:00" (24-hour clock)`);
    const days = match[1] === "daily" ? [0, 1, 2, 3, 4, 5, 6] : [DAY_NAMES.indexOf(match[1])];
    return { days, hour: Number(match[2]), minute: Number(match[3]), text: `${match[1]} ${match[2]}:${match[3]}` };
  });
  const enabled = raw.enabled ?? true;
  if (typeof enabled !== "boolean") throw new Error("`schedule.enabled` must be true or false");
  return { timezone, slots, enabled };
}

function isTimeZone(timezone) {
  if (typeof timezone !== "string" || timezone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The wall-clock parts of a moment in a time zone.
 *
 * @param epochMs - Moment (number)
 * @param timezone - IANA zone (string)
 * @returns `{year, month, day, hour, minute, weekday}` (object; month 1-12, weekday 0 = Sunday)
 */
export function zonedParts(epochMs, timezone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short",
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date(epochMs)).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute),
    weekday: DAY_NAMES.indexOf(parts.weekday.toLowerCase().slice(0, 3)),
  };
}

/**
 * The moment a wall-clock time in a zone happens (the earlier one in a DST overlap; a time skipped by DST moves
 * forward by the gap).
 *
 * @param wallClock - `{year, month, day, hour, minute}` (object)
 * @param timezone - IANA zone (string)
 * @returns Epoch milliseconds (number)
 */
export function zonedTimeToEpoch({ year, month, day, hour, minute }, timezone) {
  const asIfUtc = Date.UTC(year, month - 1, day, hour, minute);
  let guess = asIfUtc - offsetMs(asIfUtc, timezone);
  guess = asIfUtc - offsetMs(guess, timezone);
  return guess;
}

function offsetMs(epochMs, timezone) {
  const parts = zonedParts(epochMs, timezone);
  const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return wallAsUtc - Math.floor(epochMs / 60000) * 60000;
}

/**
 * Every slot moment in `(afterMs, untilMs]`, oldest first.
 *
 * @param schedule - From parseSchedule (object)
 * @param afterMs - Exclusive start (number)
 * @param untilMs - Inclusive end (number)
 * @returns Epoch milliseconds (number[])
 */
export function slotsBetween(schedule, afterMs, untilMs) {
  const moments = new Set();
  // One day of margin on both sides covers every UTC offset.
  for (let dayStart = afterMs - DAY_MS; dayStart <= untilMs + DAY_MS; dayStart += DAY_MS) {
    const { year, month, day, weekday } = zonedParts(dayStart, schedule.timezone);
    for (const slot of schedule.slots) {
      if (!slot.days.includes(weekday)) continue;
      const moment = zonedTimeToEpoch({ year, month, day, hour: slot.hour, minute: slot.minute }, schedule.timezone);
      if (moment > afterMs && moment <= untilMs) moments.add(moment);
    }
  }
  return [...moments].sort((left, right) => left - right);
}

/**
 * The first slot after a moment (within the next 8 days, which always holds one).
 *
 * @param schedule - From parseSchedule (object)
 * @param afterMs - Exclusive start (number)
 * @returns Epoch milliseconds, or null when the schedule is turned off (number | null)
 */
export function nextSlot(schedule, afterMs) {
  if (!schedule?.enabled) return null;
  return slotsBetween(schedule, afterMs, afterMs + 8 * DAY_MS)[0] ?? null;
}

/**
 * A slot moment as local text, e.g. "Mon 2026-12-01 19:00 (Asia/Jakarta)".
 *
 * @param epochMs - Moment (number)
 * @param timezone - IANA zone (string)
 * @returns Text (string)
 */
export function describeSlot(epochMs, timezone) {
  const parts = zonedParts(epochMs, timezone);
  const pad = (value) => String(value).padStart(2, "0");
  const dayName = DAY_NAMES[parts.weekday];
  return `${dayName[0].toUpperCase()}${dayName.slice(1)} ${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)} (${timezone})`;
}
