/**
 * Turns what a person did (the recorder's events, already matched to targets) into workflow steps (pure functions).
 *
 * Rules (spec 5.2, 5.3):
 *  - typing is one step per field with its FINAL value; type + Enter becomes `type` with `submit: true`;
 *  - repeated identical clicks in a row become one; a repeated choice in the same list or box keeps the last one;
 *  - a navigation that a click caused is no step of its own: the next step that has a target gets a `wait_for` on it first;
 *  - a navigation the person made by hand (address bar, back, forward) closes the session and opens a new one;
 *  - a login form is never recorded: a comment marks the place and the workflow is told to use a saved login;
 *  - a typed value becomes an input of the `start` node with the recording as its default; a value of a sensitive
 *    field (or one the person marked) has no default and is never kept: the input is a `secret` the run asks for.
 *
 * The output holds only what the YAML needs, plus short descriptions for `record_status`. A sensitive value is never
 * part of an event in the first place (the in-page script does not read it).
 */
import { describeChoice } from "./recorder-selectors.mjs";

export const MAX_RECORDED_STEPS = 500;
export const DUPLICATE_CLICK_WINDOW_MS = 600;
export const DUPLICATE_PRESS_WINDOW_MS = 300;
const MAX_PREVIEW_CHARS = 3;
const TEMPLATE_SYNTAX = /\{\{|\}\}|\{%|%\}/;
const SESSION_REFERENCE = (openId) => `{{#${openId}.data.session#}}`;

/**
 * Builds the recorded workflow's steps and start inputs.
 *
 * @param events - Recorder events in order: `{kind: "open", url, reason}`, `{kind: "click", choice, at}`,
 *   `{kind: "type", choice, field, label, value, sensitive, submit, at}`, `{kind: "press", key, choice, field, at}`,
 *   `{kind: "select", choice, field, option | checked, at}`, `{kind: "navigated"}`, `{kind: "login_form"}`, `{kind: "note", text}` (object[])
 * @param options - `{profile, sensitiveSteps}`: the saved login the recording ran with (string | null) and step numbers to treat as sensitive (Set<number>)
 * @returns `{nodes, variables, warnings, stepCount}`; each node `{n, id, op, ...}` or `{comment}` (object)
 */
export function buildRecording(events, { profile = null, sensitiveSteps = new Set() } = {}) {
  const state = {
    nodes: [],
    variables: [],
    warnings: [],
    profile,
    sensitiveSteps,
    number: 0,
    openCount: 0,
    closeCount: 0,
    currentOpen: null,
    pendingWait: false,
    loginNoted: false,
    queryWarned: false,
    userSteps: 0,
  };
  for (const event of events) apply(state, event);
  return { nodes: state.nodes, variables: state.variables, warnings: state.warnings, stepCount: state.nodes.filter((node) => node.n !== undefined).length };
}

function apply(state, event) {
  switch (event.kind) {
    case "open":
      return applyOpen(state, event);
    case "click":
      return applyClick(state, event);
    case "type":
      return applyType(state, event);
    case "press":
      return applyPress(state, event);
    case "select":
      return applySelect(state, event);
    case "navigated":
      state.pendingWait = true;
      return undefined;
    case "login_form":
      return applyLoginForm(state);
    case "note":
      return state.warnings.push(event.text);
    default:
      return undefined;
  }
}

function nextNumber(state) {
  state.number += 1;
  return state.number;
}

function lastNode(state) {
  for (let index = state.nodes.length - 1; index >= 0; index -= 1) if (state.nodes[index].n !== undefined) return state.nodes[index];
  return null;
}

/**
 * Drops the query string and fragment from a URL: they can hold tokens or other secrets and are not kept in a workflow.
 *
 * @param url - Absolute URL (string)
 * @returns `{url, dropped}` where `dropped` is true when a query or fragment was removed (object)
 */
export function publicStepUrl(url) {
  try {
    const parsed = new URL(url);
    return { url: `${parsed.origin}${parsed.pathname}`, dropped: parsed.search !== "" || parsed.hash !== "" };
  } catch {
    return { url: String(url), dropped: false };
  }
}

function applyOpen(state, event) {
  const { url, dropped } = publicStepUrl(event.url);
  if (dropped && !state.queryWarned) {
    state.queryWarned = true;
    state.warnings.push("A query string or fragment was left out of a recorded URL (it can hold tokens); add it to the `open` step by hand if the page needs it.");
  }
  if (event.reason === "back_forward") state.warnings.push("A back or forward navigation was recorded as opening that page again; check the steps around it.");
  if (state.currentOpen !== null) {
    state.closeCount += 1;
    state.nodes.push({ n: nextNumber(state), id: `close_${state.closeCount}`, op: "close", session: SESSION_REFERENCE(state.currentOpen), saveProfile: state.profile !== null, description: "Close the session before opening a page typed by hand" });
  }
  state.openCount += 1;
  const id = state.openCount === 1 ? "open" : `open_${state.openCount}`;
  state.currentOpen = id;
  state.pendingWait = false;
  state.nodes.push({ n: nextNumber(state), id, op: "open", url, profile: state.profile, description: `Open ${url.replace(/^https?:\/\//, "")}` });
}

function session(state) {
  return SESSION_REFERENCE(state.currentOpen ?? "open");
}

// A step with a target: after a click-caused navigation it is preceded by a wait for that same element.
function pushTargetStep(state, node) {
  if (state.pendingWait) {
    state.pendingWait = false;
    const n = nextNumber(state);
    state.nodes.push({ n, id: `s${n}`, op: "wait_for", session: session(state), target: node.target, fallbacks: node.fallbacks, state: "visible", brittle: node.brittle, description: `Wait for ${node.targetDescription}`, scoped: node.scoped });
  }
  const n = nextNumber(state);
  state.userSteps += 1;
  const full = { ...node, n, id: `s${n}`, session: session(state) };
  state.nodes.push(full);
  return full;
}

function targetFields(choice) {
  return { target: choice.primary, fallbacks: choice.fallbacks, brittle: choice.brittle, scoped: choice.scoped, targetDescription: describeChoice(choice) };
}

function applyClick(state, event) {
  const previous = lastNode(state);
  const fields = targetFields(event.choice);
  if (previous?.op === "click" && JSON.stringify(previous.target) === JSON.stringify(fields.target) && event.at - previous.at <= DUPLICATE_CLICK_WINDOW_MS) return;
  pushTargetStep(state, { op: "click", at: event.at, ...fields, description: `Click ${fields.targetDescription}` });
}

function applySelect(state, event) {
  const previous = lastNode(state);
  const fields = targetFields(event.choice);
  const description = event.option !== undefined ? `Choose "${event.option}" in ${fields.targetDescription}` : `${event.checked ? "Check" : "Uncheck"} ${fields.targetDescription}`;
  if (previous?.op === "select" && previous.field === event.field) {
    Object.assign(previous, { option: event.option, checked: event.checked, description, at: event.at });
    return;
  }
  pushTargetStep(state, { op: "select", at: event.at, field: event.field, option: event.option, checked: event.checked, ...fields, description });
}

function applyPress(state, event) {
  const previous = lastNode(state);
  if (event.key === "Enter" && previous?.op === "type" && !previous.submit && event.field !== undefined && previous.field === event.field) {
    previous.submit = true;
    previous.description = `${previous.description} and press Enter`;
    return;
  }
  const fields = event.choice ? targetFields(event.choice) : null;
  if (previous?.op === "press" && previous.key === event.key && JSON.stringify(previous.target ?? null) === JSON.stringify(fields?.target ?? null) && event.at - previous.at <= DUPLICATE_PRESS_WINDOW_MS) return;
  if (fields === null) {
    const n = nextNumber(state);
    state.userSteps += 1;
    state.nodes.push({ n, id: `s${n}`, op: "press", session: session(state), key: event.key, at: event.at, description: `Press ${event.key} on the page` });
    return;
  }
  pushTargetStep(state, { op: "press", key: event.key, at: event.at, ...fields, description: `Press ${event.key} on ${fields.targetDescription}` });
}

function applyType(state, event) {
  const fields = targetFields(event.choice);
  const label = cleanLabel(event.label);
  const previous = lastNode(state);
  const sameField = previous?.op === "type" && previous.field === event.field && !previous.submit;
  if (!event.sensitive && event.value === "") {
    // Typed and deleted again: the field ends up as it was.
    if (sameField) removeLast(state, previous);
    state.warnings.push(`A field${label ? ` ("${label}")` : ""} was cleared; clearing a field is not recorded.`);
    return;
  }
  if (sameField) removeLast(state, previous);
  const upcoming = state.number + 1 + (state.pendingWait ? 1 : 0);
  const sensitive = event.sensitive === true || state.sensitiveSteps.has(upcoming) || (typeof event.value === "string" && TEMPLATE_SYNTAX.test(event.value));
  const variable = createVariable(state, label, sensitive ? null : event.value);
  const node = pushTargetStep(state, {
    op: "type",
    at: event.at,
    field: event.field,
    text: `{{#start.${variable.variable}#}}`,
    sensitive,
    submit: event.submit === true,
    valuePreview: sensitive ? null : previewOf(event.value),
    ...fields,
    description: describeTyping(fields.targetDescription, sensitive, event.value, event.submit === true),
  });
  node.variable = variable.variable;
}

function removeLast(state, node) {
  const index = state.nodes.lastIndexOf(node);
  if (index >= 0) state.nodes.splice(index, 1);
  state.number -= 1;
  state.userSteps -= 1;
  state.variables = state.variables.filter((variable) => variable.variable !== node.variable);
}

function describeTyping(targetDescription, sensitive, value, submit) {
  const tail = submit ? " and press Enter" : "";
  if (sensitive) return `Type into ${targetDescription} (sensitive: value not recorded)${tail}`;
  return `Type into ${targetDescription} (${value.length} characters: ${previewOf(value)})${tail}`;
}

/**
 * The few characters `record_status` shows of a typed value: its first three, then an ellipsis (Q8 default).
 *
 * @param value - The typed value (string)
 * @returns A quoted preview such as `"Lap…"` (string)
 */
export function previewOf(value) {
  const characters = [...String(value)];
  return characters.length <= MAX_PREVIEW_CHARS ? `"${characters.join("")}"` : `"${characters.slice(0, MAX_PREVIEW_CHARS).join("")}…"`;
}

function cleanLabel(label) {
  const text = String(label ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  return TEMPLATE_SYNTAX.test(text) ? "" : text;
}

/**
 * Makes a start-input name from a field's label: lower-case letters, digits and `_`.
 *
 * @param label - The field's accessible name (string)
 * @returns A name such as `cari_tugas`; `isian` when the label has no usable characters (string)
 */
export function variableNameFor(label) {
  const base = String(label)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32)
    .replace(/_+$/g, "");
  if (base === "") return "isian";
  return /^[0-9]/.test(base) ? `isian_${base}` : base;
}

function createVariable(state, label, defaultValue) {
  const base = variableNameFor(label);
  let variable = base;
  for (let suffix = 2; state.variables.some((existing) => existing.variable === variable); suffix += 1) variable = `${base}_${suffix}`;
  const entry = defaultValue === null ? { variable, label: label || variable, sensitive: true } : { variable, label: label || variable, sensitive: false, default: defaultValue };
  state.variables.push(entry);
  return entry;
}

function applyLoginForm(state) {
  const previous = state.nodes[state.nodes.length - 1];
  state.pendingWait = false;
  if (previous?.comment === LOGIN_COMMENT_MARK) return;
  state.nodes.push({ comment: LOGIN_COMMENT_MARK });
  if (!state.loginNoted) {
    state.loginNoted = true;
    state.warnings.push("A login form was NOT recorded. Log in once with `browser-automation.login`, then open the session with that profile; this workflow uses the saved login.");
  }
}

export const LOGIN_COMMENT_MARK = "login";

/**
 * Replaces row text that equals a typed (non-sensitive) value with that value's template, so a recorded
 * "search for X, then act on the row for X" follows the input.
 *
 * @param recording - From buildRecording (object)
 * @returns The same recording with templated `within` text, and a warning for row text that looks dynamic (object)
 */
export function linkRowTextToInputs(recording) {
  const byValue = new Map(recording.variables.filter((variable) => !variable.sensitive && typeof variable.default === "string").map((variable) => [variable.default, variable.variable]));
  const rewrite = (target) => {
    if (!target?.within?.has_text) return target;
    const variable = byValue.get(target.within.has_text);
    return variable === undefined ? target : { ...target, within: { ...target.within, has_text: `{{#start.${variable}#}}` } };
  };
  const warned = new Set();
  for (const node of recording.nodes) {
    if (!node.target) continue;
    node.target = rewrite(node.target);
    node.fallbacks = (node.fallbacks ?? []).map(rewrite);
    const rowText = node.target.within?.has_text;
    if (typeof rowText === "string" && !rowText.startsWith("{{") && looksDynamic(rowText) && !warned.has(rowText)) {
      warned.add(rowText);
      recording.warnings.push(`Step ${node.n} is scoped to a row or card whose text "${rowText}" looks like data that changes; make it an input if the workflow should handle other rows.`);
    }
    if (node.brittle) recording.warnings.push(`Step ${node.n} (${node.op}) could only be located with a structural CSS path, which breaks easily; check it by hand.`);
  }
  return recording;
}

function looksDynamic(text) {
  return /\d{3,}/.test(text) || /(^|\s)\d+([.,]\d+)?(\s|$)/.test(text);
}
