/**
 * Chooses the target for a recorded action from the candidates the in-page script found (pure functions).
 *
 * Ranking, best first (spec 5.4): a test id, role + accessible name, label, placeholder or `name` attribute, a stable
 * id, short exact text, an attribute selector, and last a structural CSS path, which is marked brittle. A candidate
 * is only usable when it matches exactly ONE element. A target inside a repeated row or card can be scoped with
 * `within` (the row's role and a fragment of text that tells it apart) instead of an index.
 *
 * Everything that comes from the page is untrusted data: each chosen target passes `normalizeTarget`, and a string
 * that contains workflow template syntax is never used.
 */
import { normalizeTarget } from "./target.mjs";

export const KIND_RANK = Object.freeze({ testid: 1, role: 2, label: 3, placeholder: 3.2, name: 3.4, id: 4, text: 5, attribute: 6, structural: 7 });
const VOLATILE_TEXT_RANK = 6.5;
const SCOPE_PENALTY = 0.5;
const MAX_FALLBACKS = 2;

// Ids made by frameworks and bundlers: `:r1:`, `ember123`, `css-1x2y3z`, `radix-:r3:`, uuids, long hex, a long numeric tail.
const GENERATED_ID_PATTERNS = [
  /^:.*:$/,
  /^(ember|react|vue|ng|mui|radix|headlessui|rc|downshift|css|sc|jsx|svelte)[-_:]?[\w:-]*\d/i,
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i,
  /^[a-f0-9]{16,}$/i,
  /\d{4,}$/,
  /^[a-z]+-[a-z0-9]{5,8}-\d+$/i,
  /(^|[-_])[a-z0-9]{6,}\d[a-z0-9]*$/i,
  /^_?[a-z]{1,3}\d{3,}/i,
];
const TEMPLATE_SYNTAX = /\{\{|\}\}|\{%|%\}/;

/**
 * Tells whether an element id looks generated, so it would change between page loads.
 *
 * @param identifier - The id attribute (string)
 * @returns True when it should not be trusted as a selector (boolean)
 */
export function looksGeneratedId(identifier) {
  const value = String(identifier);
  if (value.length < 2 || value.length > 60) return true;
  return GENERATED_ID_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Tells whether visible text is likely to change between visits: counts, dates, times, ids and other numbers.
 *
 * @param text - Visible text (string)
 * @returns True when the text should rank below attribute selectors (boolean)
 */
export function looksVolatileText(text) {
  const value = String(text);
  if (/\d{3,}/.test(value)) return true;
  if (/(^|\s)\d+([.,]\d+)?(\s|$)/.test(value)) return true;
  if (/\d{1,2}[:.]\d{2}/.test(value)) return true;
  if (/\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}/.test(value)) return true;
  return /\b(today|yesterday|ago|hari ini|kemarin|lalu|baru saja|just now)\b/i.test(value);
}

/**
 * Checks that nothing in a target (or its scope) carries workflow template syntax from the page.
 *
 * @param target - A target object (object)
 * @returns True when every string is free of template syntax (boolean)
 */
export function isTemplateSafe(target) {
  if (typeof target === "string") return !TEMPLATE_SYNTAX.test(target);
  if (target === null || typeof target !== "object") return true;
  return Object.values(target).every(isTemplateSafe);
}

function validTarget(target) {
  try {
    normalizeTarget(target, { label: "target", allowRef: false });
    return isTemplateSafe(target);
  } catch {
    return false;
  }
}

function rankOf(candidate) {
  const { kind, target } = candidate;
  if (kind === "id" && looksGeneratedId(String(target.css ?? "").replace(/^#/, "").replace(/\\(.)/g, "$1"))) return null;
  if (kind === "text" && looksVolatileText(target.text)) return VOLATILE_TEXT_RANK;
  return KIND_RANK[kind] ?? null;
}

// Candidates that are exactly one element, are the element, are valid targets, and are not a generated id.
function usable(candidates, scopeTarget) {
  const list = [];
  for (const candidate of candidates ?? []) {
    if (!candidate || typeof candidate !== "object" || candidate.matches !== 1 || candidate.same !== true) continue;
    const rank = rankOf(candidate);
    if (rank === null) continue;
    const target = scopeTarget ? { ...candidate.target, within: scopeTarget } : candidate.target;
    if (!validTarget(target)) continue;
    list.push({ kind: candidate.kind, target, rank: scopeTarget ? rank + SCOPE_PENALTY : rank, scoped: Boolean(scopeTarget), brittle: candidate.kind === "structural" });
  }
  return list.sort((left, right) => left.rank - right.rank);
}

/**
 * Picks the primary target and up to two fallbacks for one element.
 *
 * @param element - The in-page description: `{candidates, container?: {role, has_text, matches, candidates}, name, role, ...}` (object)
 * @param options - `{rowText}`: a function that maps a row's text fragment to a template when it equals a typed value (function, optional)
 * @returns `{primary, fallbacks, kind, brittle, scoped}` or `null` when nothing identifies the element (object | null)
 */
export function chooseTarget(element, { rowText = (text) => text } = {}) {
  const global = usable(element.candidates, null);
  const container = element.container;
  let scoped = [];
  if (container && container.matches === 1 && typeof container.has_text === "string" && validTarget({ role: container.role, has_text: container.has_text })) {
    const scope = { role: container.role, has_text: rowText(container.has_text) };
    scoped = usable(container.candidates, scope);
  }
  const ordered = [...global, ...scoped].sort((left, right) => left.rank - right.rank || Number(left.scoped) - Number(right.scoped));
  if (ordered.length === 0) return null;
  const [best] = ordered;
  const fallbacks = [];
  const seenKinds = new Set([best.kind]);
  for (const candidate of ordered.slice(1)) {
    if (fallbacks.length >= MAX_FALLBACKS) break;
    // A fallback is used only when the primary matches nothing, so it must be as safe: no structural path, no volatile text.
    if (candidate.brittle || candidate.rank >= VOLATILE_TEXT_RANK || seenKinds.has(candidate.kind)) continue;
    if (JSON.stringify(candidate.target) === JSON.stringify(best.target)) continue;
    seenKinds.add(candidate.kind);
    fallbacks.push(candidate.target);
  }
  return { primary: best.target, fallbacks, kind: best.kind, brittle: best.brittle, scoped: best.scoped };
}

/**
 * Describes a chosen target in words for `record_status` and warnings (never a typed value).
 *
 * @param choice - From chooseTarget (object)
 * @returns A short phrase such as `button "Selesai" in row "Laporan Q4"` (string)
 */
export function describeChoice(choice) {
  const { primary } = choice;
  const subject = primary.role ? `${primary.role}${primary.name ? ` "${primary.name}"` : ""}` : primary.label ? `field "${primary.label}"` : primary.text ? `text "${primary.text}"` : `css ${primary.css}`;
  return primary.within ? `${subject} in ${primary.within.role} "${primary.within.has_text}"` : subject;
}
