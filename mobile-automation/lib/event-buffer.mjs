/**
 * The events a session saw, in order, each with a sequence number. A cursor is the number of the last event seen:
 * take one before an action, read after it, and only what the action caused comes back (the same idea as
 * browser-automation's `network_log`). The buffer keeps the newest `capacity` events.
 */
import { invalidInput } from "./errors.mjs";

export const EVENT_BUFFER_CAPACITY = 1000;
const CURSOR_PATTERN = /^\d{1,12}$/;
const NAME_FILTER_PATTERN = /^[A-Za-z0-9_*]{1,100}$/;

/**
 * Creates a buffer.
 *
 * @param options - `{capacity, now}`; `now` returns a Date (object, optional)
 * @returns `{add, read, head, size, counts}` (object)
 */
export function createEventBuffer({ capacity = EVENT_BUFFER_CAPACITY, now = () => new Date() } = {}) {
  const entries = [];
  let lastSequence = 0;
  return {
    /**
     * Adds an event.
     *
     * @param parsed - `{time_text, pid, tag, event}` from the log parser (object)
     * @returns The stored entry (object)
     */
    add(parsed) {
      lastSequence += 1;
      const entry = { sequence: lastSequence, received_at: now().toISOString(), time_text: parsed.time_text ?? null, source_tag: parsed.tag, name: parsed.event.name, origin: parsed.event.origin, params: parsed.event.params, params_truncated: parsed.event.truncated === true };
      entries.push(entry);
      if (entries.length > capacity) entries.shift();
      return entry;
    },
    /** @returns The sequence number of the newest event, 0 when none came yet (number) */
    head: () => lastSequence,
    /** @returns Events held now (number) */
    size: () => entries.length,
    /**
     * Reads the events after a cursor.
     *
     * @param query - `{cursor, eventName, maxEntries}`; `eventName` is exact or a glob with `*` (object)
     * @returns `{events, cursor, next_cursor, truncated, dropped, total_seen}` (object)
     */
    read({ cursor = "0", eventName, maxEntries = 50 } = {}) {
      const after = parseCursor(cursor);
      const matchesName = buildNameMatcher(eventName);
      const oldest = entries.length > 0 ? entries[0].sequence : lastSequence + 1;
      const matching = entries.filter((entry) => entry.sequence > after && matchesName(entry.name));
      const events = matching.slice(0, maxEntries);
      const truncated = matching.length > events.length;
      return {
        events,
        cursor: String(lastSequence),
        next_cursor: truncated ? String(events.at(-1).sequence) : null,
        truncated,
        // Events between the cursor and the oldest one kept fell out of the buffer before they were read.
        dropped: after + 1 < oldest,
        total_seen: lastSequence,
      };
    },
  };
}

/**
 * @param cursor - The `cursor` or `next_cursor` of an earlier call (string)
 * @returns The sequence number (number)
 * @throws PluginError kind `invalid_input`
 */
export function parseCursor(cursor) {
  const text = cursor === undefined || cursor === null || cursor === "" ? "0" : String(cursor);
  if (!CURSOR_PATTERN.test(text)) throw invalidInput("`cursor` must be the `cursor` or `next_cursor` of an earlier `capture_events` call (digits)");
  return Number(text);
}

function buildNameMatcher(eventName) {
  if (eventName === undefined || eventName === "") return () => true;
  if (!NAME_FILTER_PATTERN.test(eventName)) throw invalidInput("`event_name` must be an event name, or a pattern with * such as purchase* (letters, digits, _)");
  const pattern = new RegExp(`^${eventName.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return (name) => pattern.test(name);
}
