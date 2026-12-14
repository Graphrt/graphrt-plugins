/**
 * record_start, record_status, record_pause, record_resume, record_stop: the click recorder. All are node only: a person starts a
 * recording on purpose (a visible window opens), and an agent can never watch a person's browser.
 *
 * Nothing here returns a typed sensitive value (the recorder never reads one): the results hold step descriptions,
 * input names, warnings and the workflow text.
 */
import { invalidInput } from "../lib/errors.mjs";
import { PluginError } from "../lib/shared/graphrt-plugin.mjs";

const RECORDING_PROPERTY = { type: "string", description: "Recording id from `record_start` (use `{{#<record_start step>.data.recording#}}` in a workflow)" };
const MAX_STEP_NUMBERS = 100;
// Under the plugin's 100 s call limit. A run that pauses for a person (human-input) ends the plugin process and the window with it,
// so a workflow lets the person finish while one of these steps waits.
const WAIT_PROPERTY = {
  type: "integer",
  minimum: 0,
  maximum: 85,
  default: 0,
  description: "How long this step waits (0 to 85 seconds) for the person to finish and close the window before it goes on. With 0 it does not wait",
};

const recordStartOperation = {
  name: "record_start",
  nodeOnly: true,
  title: "Start recording clicks",
  description:
    "Open a VISIBLE browser window on a page of an allowlisted site and record what you do in it: clicks, typing, key presses, choices and check boxes become the steps of a workflow, which `record_stop` returns as YAML. Returns at once with a `recording` id; the recording goes on until `record_stop`, the window is closed, 30 minutes pass or 500 steps are recorded. Password fields, the form of a login and fields that look like codes or card numbers are never read: the recorder only notes that something was typed. Log in first with `login` and pass `profile` to start logged in. The recorder watches only this window, takes no screenshots and writes no cookies. Needs a screen. Use it only on sites whose rules allow automation.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Name of the workflow to make (1 to 60 characters; it becomes the workflow's `name` in lower-case letters, digits and -)" },
      url: { type: "string", description: "The page to start on: an http:// or https:// URL on an allowlisted public host" },
      profile: { type: "string", description: "Name of a saved login (made with `login`) to start logged in; the recording is then limited to the domains it was saved for. Leave out to record without a login" },
    },
    required: ["name", "url"],
  },
  run: async ({ client, args, signal }) => {
    const startedAt = Date.now();
    try {
      return { data: await client.recorder.start({ name: args.name, url: args.url, profile: args.profile, signal }) };
    } catch (failure) {
      client.log.record({ op: "record_start", session: null, profile: null, url: args.url, result: failure instanceof PluginError ? failure.kind : "browser_error", durationMs: Date.now() - startedAt });
      throw failure;
    }
  },
};

const recordStatusOperation = {
  name: "record_status",
  nodeOnly: true,
  title: "Recording status",
  description:
    "Show a recording as it goes: its state (`recording`, `paused` or `stopped`), the steps so far (typed values appear only as their length and first three characters, and never for sensitive fields), the workflow inputs found and any warnings. Safe to call again and again; it does not stop the recording. With `wait_seconds` it waits up to that long for the window to be closed (or a limit to end the recording) before it answers, so a workflow can chain several of these while a person works.",
  parameters: { type: "object", properties: { recording: RECORDING_PROPERTY, wait_seconds: WAIT_PROPERTY }, required: ["recording"] },
  run: async ({ client, args, signal }) => ({ data: await client.recorder.status(args.recording, { waitMs: (args.wait_seconds ?? 0) * 1000, signal }) }),
};

const recordPauseOperation = {
  name: "record_pause",
  nodeOnly: true,
  title: "Pause recording",
  description:
    "Stop recording what happens in the window until `record_resume`: nothing done while paused becomes a step, a warning or a value the plugin looks at. The field being typed in is taken as it stands first, so click away from it before pausing if you want to type the rest later. If the page is a different one when you resume, the workflow opens that page itself at that point. The 30 minute limit keeps counting while paused. Pausing a recording that is already paused changes nothing.",
  parameters: { type: "object", properties: { recording: RECORDING_PROPERTY }, required: ["recording"] },
  run: async ({ client, args }) => ({ data: await client.recorder.pause(args.recording) }),
};

const recordResumeOperation = {
  name: "record_resume",
  nodeOnly: true,
  title: "Resume recording",
  description: "Start recording again after `record_pause`. Resuming a recording that is not paused changes nothing.",
  parameters: { type: "object", properties: { recording: RECORDING_PROPERTY }, required: ["recording"] },
  run: async ({ client, args }) => ({ data: await client.recorder.resume(args.recording) }),
};

const recordStopOperation = {
  name: "record_stop",
  nodeOnly: true,
  title: "Stop recording and get the workflow",
  description:
    "End the recording, close its window and return the workflow as YAML text in `workflow`, with `inputs` (what a run can be given), `warnings` (things to check by hand) and, when BROWSER_AUTOMATION_RECORDINGS_DIR is set, the `file` it was also saved to. Typed values that are not sensitive become inputs of the `start` node with the recorded text as default; a login form is left out. `sensitive_steps` lists step numbers (as `record_status` shows them) of typing steps to treat as sensitive after all: their value is dropped and the run asks for it. Ends a recording the window closing or a limit already ended, too; a recording can be collected once. With `wait_seconds` it first waits up to that long for the person to close the window, then ends the recording itself: `graphrt run` stops the whole run (and the window) at a `human-input` step, so put no such step between `record_start` and this one.",
  parameters: {
    type: "object",
    properties: {
      recording: RECORDING_PROPERTY,
      sensitive_steps: { type: "array", items: { type: "integer" }, description: "Numbers of typing steps whose value must not be kept (e.g. [3])" },
      wait_seconds: WAIT_PROPERTY,
    },
    required: ["recording"],
  },
  run: async ({ client, args, signal }) => ({ data: await client.recorder.stop(args.recording, { sensitiveSteps: parseStepNumbers(args.sensitive_steps), waitMs: (args.wait_seconds ?? 0) * 1000, signal }) }),
};

/**
 * Reads the `sensitive_steps` argument: a list of step numbers, or text that holds one (`[2,3]`, `2, 3`).
 *
 * @param value - The argument (unknown)
 * @returns The step numbers (Set<number>)
 * @throws PluginError kind `invalid_input` - Not a short list of whole numbers from 1 up
 */
export function parseStepNumbers(value) {
  if (value === undefined || value === null || value === "") return new Set();
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = list.split(/[\s,]+/).filter(Boolean);
    }
  }
  if (typeof list === "number") list = [list];
  if (!Array.isArray(list) || list.length > MAX_STEP_NUMBERS) throw invalidInput(`\`sensitive_steps\` must be a list of at most ${MAX_STEP_NUMBERS} step numbers`);
  const numbers = list.map((entry) => (typeof entry === "string" && entry.trim() !== "" ? Number(entry) : entry));
  if (!numbers.every((entry) => Number.isInteger(entry) && entry >= 1 && entry <= 1000)) throw invalidInput("`sensitive_steps` must be whole step numbers from 1 up");
  return new Set(numbers);
}

export const recordOperations = [recordStartOperation, recordStatusOperation, recordPauseOperation, recordResumeOperation, recordStopOperation];
