/**
 * Local PII detection: built-in detectors for Indonesian and international identifiers plus rules a person supplies
 * (patterns, literal terms). Pure functions, no I/O, no model. Detection favours recall: a masked non-PII value is
 * a small cost, a leaked one is not.
 */
import { invalidInput } from "./errors.mjs";
import { scanAddresses, scanPeople } from "./people-address.mjs";

export const BUILTIN_TYPES = Object.freeze(["email", "phone", "nik", "npwp", "card", "account", "person", "address"]);
const TYPE_LABEL = Object.freeze({ email: "EMAIL", phone: "PHONE", nik: "NIK", npwp: "NPWP", card: "CARD", account: "ACCOUNT", person: "PERSON", address: "ADDRESS" });
export const TYPE_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,23}$/;
const MAX_PATTERN_LENGTH = 200;
const MAX_FINDINGS = 50_000;

const NIK_PROVINCES = new Set([11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 31, 32, 33, 34, 35, 36, 51, 52, 53, 61, 62, 63, 64, 65, 71, 72, 73, 74, 75, 76, 81, 82, 91, 92, 93, 94, 95, 96]);

const digitsOf = (text) => text.replace(/\D/g, "");

/**
 * Whether a card network can have issued a number of that length: the first digit is 2 to 6 (Mastercard 2 and 5,
 * American Express, JCB and Diners 3, Visa 4, Discover, UnionPay and RuPay 6), and 15 digits belong to American
 * Express only. Order and invoice numbers of 16 to 18 digits often start with 1, and one in ten passes the Luhn check.
 *
 * @param digits - Digits only (string)
 * @returns Whether the number can be a card (boolean)
 */
function issuedByACardNetwork(digits) {
  const first = digits.charCodeAt(0) - 48;
  return digits.length === 15 ? first === 3 : first >= 2 && first <= 6;
}

/**
 * Luhn checksum, the check every payment card number passes.
 *
 * @param digits - Digits only (string)
 * @returns Whether the checksum is right (boolean)
 */
export function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/**
 * Whether 16 digits are laid out like a NIK: a province code, a birth day (women add 40) and a month that exist.
 *
 * @param digits - Exactly 16 digits (string)
 * @returns boolean
 */
export function nikShaped(digits) {
  if (!/^\d{16}$/.test(digits)) return false;
  const day = Number(digits.slice(6, 8));
  const month = Number(digits.slice(8, 10));
  return NIK_PROVINCES.has(Number(digits.slice(0, 2))) && month >= 1 && month <= 12 && ((day >= 1 && day <= 31) || (day >= 41 && day <= 71));
}

function indonesianPhone(digits) {
  const national = digits.startsWith("62") ? digits.slice(2) : digits.startsWith("0") ? digits.slice(1) : null;
  if (national === null || national.startsWith("0")) return false;
  if (national.startsWith("8")) return national.length >= 9 && national.length <= 12;
  return /^[1-79]/.test(national) && national.length >= 8 && national.length <= 11;
}

/**
 * The one form shared by every way of writing the same phone number, so that `0812-3456-7890`, `+62 812 3456 7890`
 * and `6281234567890` get one token. An Indonesian number (a leading 0, 62 or +62, with or without the 0 kept after
 * the country code) becomes `+62` and the number without its leading 0; another country keeps its country code
 * (`00` is the same as `+`). Spaces, dots, dashes and brackets never matter.
 *
 * @param raw - The phone number as written (string)
 * @returns Canonical form such as `+6281234567890` (string)
 */
export function normalizePhone(raw) {
  const digits = digitsOf(raw);
  const plain = raw.trim();
  if (plain.startsWith("+") || plain.startsWith("00")) {
    const international = plain.startsWith("00") ? digits.slice(2) : digits;
    return international.startsWith("62") ? `+62${international.slice(2).replace(/^0/, "")}` : `+${international}`;
  }
  if (digits.startsWith("62")) return `+62${digits.slice(2).replace(/^0/, "")}`;
  if (digits.startsWith("0")) return `+62${digits.slice(1)}`;
  return `+${digits}`;
}

// Each scanner returns `{start, end}` spans of the text it recognises. `group` narrows a span to a capture group.
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
const SIXTEEN = /(?<![\d])\d{16}(?![\d])/g;
const CARD = /(?<![\d])\d(?:[ -]?\d){12,18}(?![\d])/g;
const NPWP_FORMATTED = /(?<![\d.])\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}(?![\d])/g;
const FIFTEEN = /(?<![\d])\d{15}(?![\d])/g;
const NPWP_CONTEXT = /npwp\s*(?:no\.?|number|nomor)?\s*[:#]?\s*(\d[\d.\- ]{13,22}\d)/gi;
const ACCOUNT_CONTEXT = /(?:no\.?\s*rek(?:ening)?|nomor\s+rekening|norek|rekening|account\s*(?:no\.?|number|num|#)|acc(?:ount)?\.?\s*no\.?|a\/c(?:\s*no\.?)?|iban)\s*(?:[a-z]{2,12}\s*)?[:#.\-]?\s*(\d[\d -]{5,22}\d)/gi;
const PHONE_CANDIDATE = /(?<![\w+])(?:\+|00)?\(?\d[\d ()./-]{6,20}\d(?![\d])/g;


function phoneLike(raw) {
  const digits = digitsOf(raw);
  if (/^(\+|00)/.test(raw)) {
    const international = raw.startsWith("00") ? digits.slice(2) : digits;
    return international.length >= 8 && international.length <= 15;
  }
  return indonesianPhone(digits);
}

// A candidate may hold two numbers written one after the other, so when the whole run is not a phone number, the
// longest run of its words that is one is taken, then the search goes on after it.
function phoneSpans(text, span) {
  if (phoneLike(text.slice(span.start, span.end))) return [span];
  const words = [...text.slice(span.start, span.end).matchAll(/\S+/g)].map((word) => ({ start: span.start + word.index, end: span.start + word.index + word[0].length }));
  const found = [];
  let first = 0;
  while (first < words.length) {
    let last = words.length - 1;
    while (last >= first && !phoneLike(text.slice(words[first].start, words[last].end))) last -= 1;
    if (last >= first) {
      found.push({ start: words[first].start, end: words[last].end });
      first = last + 1;
    } else {
      first += 1;
    }
  }
  return found;
}

function* matches(regex, text, group = 0) {
  for (const match of text.matchAll(regex)) {
    if (group === 0) {
      yield { start: match.index, end: match.index + match[0].length };
    } else if (match[group] !== undefined) {
      const offset = match[0].indexOf(match[group]);
      yield { start: match.index + offset, end: match.index + offset + match[group].length };
    }
  }
}

const SCANNERS = {
  email: (text) => [...matches(EMAIL, text)],
  nik: (text) => [...matches(SIXTEEN, text)].filter((span) => nikShaped(text.slice(span.start, span.end))),
  card: (text) => [...matches(CARD, text)].filter((span) => {
    const digits = digitsOf(text.slice(span.start, span.end));
    return digits.length >= 15 && digits.length <= 19 && issuedByACardNetwork(digits) && luhnValid(digits);
  }),
  npwp: (text) => [
    ...matches(NPWP_FORMATTED, text),
    ...[...matches(FIFTEEN, text)],
    ...[...matches(NPWP_CONTEXT, text, 1)].filter((span) => [15, 16].includes(digitsOf(text.slice(span.start, span.end)).length)),
  ],
  account: (text) => [...matches(ACCOUNT_CONTEXT, text, 1)].filter((span) => {
    const length = digitsOf(text.slice(span.start, span.end)).length;
    return length >= 6 && length <= 20;
  }),
  phone: (text) => [...matches(PHONE_CANDIDATE, text)].flatMap((span) => phoneSpans(text, span)).map((span) => ({ ...span, key: normalizePhone(text.slice(span.start, span.end)) })),
  address: (text) => scanAddresses(text).map((span) => ({ ...span, trim: true })),
  person: (text) => scanPeople(text),
};

// Order is the priority when two detectors claim the same characters: the more specific one wins.
const BUILTIN_ORDER = ["nik", "card", "npwp", "email", "account", "phone", "address", "person"];

/**
 * Checks a user-written regular expression before it is compiled. Patterns come from a workflow author's own file,
 * but a pattern that can run for minutes would still freeze every workflow that uses the plugin.
 *
 * @param source - The pattern text (string)
 * @param flags - Optional flags, from `i`, `m`, `s`, `u` (string)
 * @param label - Name used in messages (string)
 * @returns A global RegExp (RegExp)
 * @throws PluginError kind `invalid_input` - When it is too long, risky, empty-matching or does not compile
 */
export function compileUserPattern(source, flags, label) {
  if (typeof source !== "string" || source === "" || source.length > MAX_PATTERN_LENGTH) throw invalidInput(`Pattern \`${label}\` must be a text of 1 to ${MAX_PATTERN_LENGTH} characters`);
  if (/\\[1-9]|\(\?<?[=!]/.test(source)) throw invalidInput(`Pattern \`${label}\` uses a back-reference or lookaround, which is not allowed; write it without them`);
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/.test(source)) throw invalidInput(`Pattern \`${label}\` repeats a group that already repeats (like \`(a+)+\`), which can hang; simplify it`);
  const cleanFlags = flags ?? "";
  if (!/^[imsu]*$/.test(cleanFlags)) throw invalidInput(`Pattern \`${label}\`: flags may only be i, m, s or u`);
  let regex;
  try {
    regex = new RegExp(source, `${cleanFlags}g`);
  } catch {
    throw invalidInput(`Pattern \`${label}\` is not a valid regular expression`);
  }
  if (regex.test("")) throw invalidInput(`Pattern \`${label}\` matches the empty text; make it need at least one character`);
  regex.lastIndex = 0;
  return regex;
}

// The parts of `span` that no kept finding covers (`covered` marks the kept characters), without the blanks and
// punctuation at their edges.
function freePieces(text, span, covered) {
  const pieces = [];
  let from = span.start;
  for (let index = span.start; index <= span.end; index += 1) {
    if (index < span.end && covered[index] === 0) continue;
    if (index > from) {
      const part = text.slice(from, index);
      const start = from + /^[\s,.;:]*/.exec(part)[0].length;
      const end = index - /[\s,.;:]*$/.exec(part)[0].length;
      if (end - start >= 3) pieces.push({ ...span, start, end });
    }
    from = index + 1;
  }
  return pieces;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Turns the settings into a detector. See `parseSettings` in config.mjs for the shape of `settings`.
 *
 * @param settings - `{detect, allow, terms, patterns}` already validated (object)
 * @returns `{scan(text) => findings[]}` where a finding is `{start, end, type}` (object)
 */
export function createDetector(settings) {
  const allow = new Set(settings.allow.map((value) => value.toLowerCase()));
  const custom = [
    ...settings.patterns.map((pattern) => ({ type: pattern.name, regex: compileUserPattern(pattern.regex, pattern.flags, pattern.name) })),
    ...settings.terms.map((term) => ({ type: term.type, regex: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term.value)}(?![\\p{L}\\p{N}])`, "giu") })),
  ];
  const builtin = BUILTIN_ORDER.filter((name) => settings.detect.includes(name));

  return {
    scan(text) {
      if (typeof text !== "string" || text === "") return [];
      const candidates = [];
      for (const rule of custom) {
        for (const span of matches(rule.regex, text)) candidates.push({ ...span, type: rule.type });
      }
      for (const name of builtin) {
        for (const span of SCANNERS[name](text)) candidates.push({ ...span, type: TYPE_LABEL[name] });
      }
      // `candidates` is in priority order; keep a span only when it does not overlap one already kept. An address
      // may be a whole line after "Alamat:", so it keeps the parts around a phone number or email in it.
      const kept = [];
      const covered = new Uint8Array(text.length);
      for (const candidate of candidates) {
        if (candidate.end <= candidate.start) continue;
        const pieces = candidate.trim ? freePieces(text, candidate, covered) : covered.subarray(candidate.start, candidate.end).some(Boolean) ? [] : [candidate];
        for (const piece of pieces) {
          if (allow.has(text.slice(piece.start, piece.end).toLowerCase())) continue;
          covered.fill(1, piece.start, piece.end);
          kept.push(piece);
          if (kept.length > MAX_FINDINGS) throw invalidInput(`More than ${MAX_FINDINGS} personal values in one text; split the input`);
        }
      }
      return kept.sort((a, b) => a.start - b.start);
    },
  };
}
