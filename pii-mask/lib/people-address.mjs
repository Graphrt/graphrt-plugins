/**
 * Local detection of person names and street addresses, with no model. Both are heuristics on the words around the
 * value (a title, a label, an address marker), not a model of meaning, so each trades some precision and recall; the
 * README states the trade. Every scan is a single pass over the text with no nested repeats, so a large text cannot
 * freeze the shared plugin process.
 */
import { ADDRESS_ABBREVIATIONS, GIVEN_NAMES, NAME_PARTICLES, NAME_STOP_WORDS, TITLE_WORDS } from "./names-id.mjs";

const MAX_NAME_TOKENS = 4;
const MAX_STREET_TOKENS = 4;
const MAX_LABEL_ADDRESS = 200;

const TITLE_LOWER = new Set([...TITLE_WORDS, "H"].map((word) => word.toLowerCase()));
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*/uy;
const NAME_WORD = /\p{L}[\p{L}\p{M}'’-]*/uy;

const isCapitalised = (word) => /^\p{Lu}/u.test(word);
const isAllCaps = (word) => word.length > 1 && word === word.toUpperCase() && word !== word.toLowerCase();

// Reads one word at `position` (sticky), after spaces or tabs on the same line. Returns `{start, end, word}` or null.
function wordAt(text, position, pattern) {
  let start = position;
  while (text[start] === " " || text[start] === "\t") start += 1;
  if (start === position && position !== 0 && start < text.length && /[\p{L}\p{N}]/u.test(text[position - 1] ?? "")) return null;
  pattern.lastIndex = start;
  const match = pattern.exec(text);
  return match ? { start, end: start + match[0].length, word: match[0], gap: start - position } : null;
}

/**
 * Reads a name that starts at `position` (right after a title or label). A word belongs to the name when it starts
 * with a capital letter (or is all capitals, as on forms), or is a listed given name in any case, or is a particle
 * such as "bin" between two name words. The name stops at the first stop word, a number, a comma or a line end.
 *
 * @param text - The whole text (string)
 * @param position - Where to start reading (number)
 * @param allowLower - Whether a lower-case word is a name when it is a listed given name (boolean)
 * @returns `{start, end}` or null when no name follows
 */
function nameAfter(text, position, allowLower) {
  let cursor = position;
  let first = null;
  let last = null;
  let count = 0;
  let pendingParticle = null;
  while (count < MAX_NAME_TOKENS) {
    const next = wordAt(text, cursor, NAME_WORD);
    if (!next || (cursor !== position && next.gap === 0)) break;
    // Digits or a dot glued to the word mean it is not a plain name word ("Budi2", "Sdr.").
    const lower = next.word.toLowerCase().replace(/['’]/g, "");
    // A second title ("Dear Mr. Kevin", "Yth. Bapak Andi") is skipped, with its dot.
    if (count === 0 && TITLE_LOWER.has(lower) && isCapitalised(next.word)) {
      cursor = text[next.end] === "." ? next.end + 1 : next.end;
      continue;
    }
    if (NAME_STOP_WORDS.has(lower)) break;
    const named = isCapitalised(next.word) || isAllCaps(next.word) || (allowLower && GIVEN_NAMES.has(lower));
    if (!named && NAME_PARTICLES.has(lower) && count > 0 && pendingParticle === null) {
      pendingParticle = next;
      cursor = next.end;
      continue;
    }
    if (!named) break;
    if (pendingParticle) pendingParticle = null;
    first ??= next;
    last = next;
    count += 1;
    cursor = next.end;
  }
  return first ? { start: first.start, end: last.end } : null;
}

const TITLE_CUE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...TITLE_WORDS, "H"].join("|")})\\.?(?=[ \\t]+\\S)`, "giu");
const LABEL_CUE = new RegExp(
  "(?<![\\p{L}\\p{N}])(?:" +
    "a\\.n\\.?|a/n|atas\\s+nama|nama\\s+(?:saya|aku|kami)(?:\\s+adalah)?|saya\\s+bernama|my\\s+name\\s+is|" +
    "(?:nama(?:\\s+(?:lengkap|pelanggan|customer|pemohon|pemilik|penerima|pengirim|ibu\\s+kandung))?|(?:full\\s+|customer\\s+|first\\s+|last\\s+)?name|penerima|pengirim|attn)\\s*[:=]" +
    ")",
  "giu",
);

// A cue that is a title ("Bapak Budi") must start with a capital letter; "bu" and "pak" are also everyday words.
const startsWithCapital = (text, index) => /\p{Lu}/u.test(text[index]);

function personAfterCues(text) {
  const spans = [];
  for (const cue of text.matchAll(TITLE_CUE)) {
    if (!startsWithCapital(text, cue.index)) continue;
    const span = nameAfter(text, cue.index + cue[0].length, true);
    if (span) spans.push(span);
  }
  for (const cue of text.matchAll(LABEL_CUE)) {
    const span = nameAfter(text, cue.index + cue[0].length, true);
    if (span) spans.push(span);
  }
  return spans;
}

// Two or more capitalised words in a row that include a common given name ("Budi Santoso"). The run starts at the
// first given name, so a capitalised word before it ("Terima kasih Budi Santoso") is not pulled in.
function personByGivenName(text) {
  const spans = [];
  const words = [...text.matchAll(/\p{L}[\p{L}\p{M}'’-]*/gu)];
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    const lower = word[0].toLowerCase().replace(/['’]/g, "");
    if (!GIVEN_NAMES.has(lower) || !(isCapitalised(word[0]) || isAllCaps(word[0])) || NAME_STOP_WORDS.has(lower)) {
      index += 1;
      continue;
    }
    let last = index;
    while (last + 1 < words.length && last - index + 1 < MAX_NAME_TOKENS) {
      const next = words[last + 1];
      const between = text.slice(words[last].index + words[last][0].length, next.index);
      const nextLower = next[0].toLowerCase().replace(/['’]/g, "");
      if (!/^[ \t]+$/.test(between) || !(isCapitalised(next[0]) || isAllCaps(next[0])) || NAME_STOP_WORDS.has(nextLower)) break;
      last += 1;
    }
    if (last > index) spans.push({ start: word.index, end: words[last].index + words[last][0].length });
    index = last + 1;
  }
  return spans;
}

/**
 * Finds person names: after a title or label ("Bapak Budi Santoso", "a.n. Siti", "Nama: Dewi Lestari"), and two or
 * more capitalised words that include a common Indonesian given name ("Budi Santoso").
 *
 * @param text - The text to scan (string)
 * @returns Spans `{start, end}` (array)
 */
export function scanPeople(text) {
  return [...personAfterCues(text), ...personByGivenName(text)];
}

// ---------------------------------------------------------------------------------------------------------------
// Addresses

const STREET_ABBREVIATION = /(?<![\p{L}\p{N}])(?:Jl|Jln|Gg|Lr)(?![\p{L}\p{N}])\.?/giu;
const STREET_WORD = /(?<![\p{L}\p{N}])(?:Jalan|Gang|Lorong|JALAN|GANG|LORONG)(?![\p{L}\p{N}])\.?/gu;
const ADMIN_UNIT = /(?<![\p{L}\p{N}])(?:Kelurahan|Kel|Desa|Dusun|Dsn|Kecamatan|Kec)(?![\p{L}\p{N}])\.?/giu;
const WEAK_UNIT = /(?<![\p{L}\p{N}])(?:Kabupaten|Kab|Kota|Kotamadya|Provinsi|Prov)(?![\p{L}\p{N}])\.?/giu;
const RT_RW = /(?<![\p{L}\p{N}])RT\.?\s*\d{1,3}(?:\s*\/\s*(?:RW\.?\s*)?\d{1,3}|[ ,]*RW\.?\s*\d{1,3})?(?!\d)|(?<![\p{L}\p{N}])RW\.?\s*\d{1,3}(?!\d)/gu;
const POSTAL_LABEL = /(?<![\p{L}\p{N}])(?:kode\s*pos|postal\s*code|zip(?:\s*code)?)\s*[:.]?\s*\d{5}(?!\d)/giu;
const HOUSE_NUMBER = /(?<![\p{L}\p{N}])(?:No|Nomor|Nmr)\.?\s*\d+[A-Za-z]?(?:[-/]\d+[A-Za-z]?)*(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(?:Blok|Kav|Kavling|Lt|Lantai)\.?\s*[A-Za-z]?\d*[A-Za-z]?(?:[-/]\d+[A-Za-z]?)*(?![\p{L}\p{N}])/giu;
const BARE_POSTAL = /(?<![\p{L}\p{N}.,/-])\d{5}(?![\p{L}\p{N}])/gu;
const ADDRESS_LABEL = /(?<![\p{L}\p{N}])(?:alamat(?:\s+(?:lengkap|rumah|kantor|pengiriman|tagihan|domisili|ktp|surat))?|domisili|(?:shipping\s+|billing\s+|home\s+|delivery\s+)?address)\s*[:=]\s*/giu;

// Words that end a street or area name: the next part of the address, or a field label.
const ADDRESS_STOP = new Set(["no", "nomor", "nmr", "blok", "rt", "rw", "kel", "kelurahan", "kec", "kecamatan", "kab", "kabupaten", "kota", "prov", "provinsi", "desa", "dusun", "dsn", "lt", "lantai", "kode", "pos", "telp", "tel", "hp", "email", "wa", "jl", "jln", "gg", "kav", "kavling", "dan", "atau", "yang", "untuk", "mohon", "tolong"]);

// Reads the name words after an address marker: up to `limit` words on the same line; after the first, a word must
// start with a capital letter or a digit (unless the whole address is written in lower case).
function addressNameAfter(text, position, limit) {
  let cursor = position;
  let first = null;
  let last = null;
  let count = 0;
  let lowerStyle = false;
  while (count < limit) {
    const next = wordAt(text, cursor, WORD);
    if (!next || (cursor !== position && next.gap === 0)) break;
    const bare = next.word.toLowerCase().replace(/['’]/g, "");
    if (ADDRESS_STOP.has(bare)) break;
    const capital = isCapitalised(next.word) || /^\d/.test(next.word) || isAllCaps(next.word);
    if (count === 0) lowerStyle = !capital;
    else if (!capital && !lowerStyle) break;
    first ??= next;
    last = next;
    count += 1;
    cursor = next.end;
    // A dot after a full word ends the sentence; after a known abbreviation ("Jend.") it does not.
    if (text[cursor] === ".") {
      if (ADDRESS_ABBREVIATIONS.has(bare)) cursor += 1;
      else break;
    } else if (text[cursor] === "," || text[cursor] === ";" || text[cursor] === "\n") {
      break;
    }
  }
  return first ? { start: first.start, end: Math.max(last.end, Math.min(cursor, text.length)) } : null;
}

function markerSpans(regex, text, { needCapital, limit, strong }) {
  const spans = [];
  for (const marker of text.matchAll(regex)) {
    // "Jalan" and "Gang" are everyday words: the name after them must start with a capital letter or a digit.
    const name = addressNameAfter(text, marker.index + marker[0].length, limit);
    if (!name) continue;
    if (needCapital && !/^[\p{Lu}\d]/u.test(text[name.start])) continue;
    spans.push({ start: marker.index, end: name.end, strong });
  }
  return spans;
}

function plainSpans(regex, text, strong) {
  return [...text.matchAll(regex)].map((match) => ({ start: match.index, end: match.index + match[0].length, strong }));
}

const CHAIN_GAP = /^[ \t,;:./-]{0,6}$|^[ \t,;:./-]{0,3}\n[ \t,;:./-]{0,3}$/;

// Joins parts that follow each other into one address, and keeps a chain only when it holds a strong part (a street,
// an RT/RW, a kelurahan, a "kode pos"): "No. 5" or "Kota Bandung" alone is not an address.
function chainSpans(parts, text) {
  const sorted = parts.sort((a, b) => a.start - b.start || b.end - a.end);
  const chains = [];
  for (const part of sorted) {
    const current = chains[chains.length - 1];
    if (current && (part.start < current.end || CHAIN_GAP.test(text.slice(current.end, part.start)))) {
      current.end = Math.max(current.end, part.end);
      current.strong ||= part.strong;
    } else {
      chains.push({ ...part });
    }
  }
  return chains.filter((chain) => chain.strong).map(({ start, end }) => ({ start, end }));
}

// Where another field starts inside an address line ("..., telp 0812...", "email a@b").
const FIELD_WORD = /[,;]?\s+(?:telp?|tel|hp|no\.?\s*hp|wa|whatsapp|email|e-mail|phone|nik|npwp)\b/i;

// The end of "Alamat: ..." : the end of the line, a ";", or the end of the sentence (a dot, then a capital letter,
// that does not follow an address abbreviation), at most MAX_LABEL_ADDRESS characters.
function labelAddressEnd(text, from) {
  const limit = Math.min(text.length, from + MAX_LABEL_ADDRESS);
  let index = from;
  while (index < limit) {
    const character = text[index];
    if (character === "\n" || character === ";") break;
    if ((character === "." || character === "!" || character === "?") && /^\s+\p{Lu}/u.test(text.slice(index + 1, index + 4))) {
      const previous = /([\p{L}]+)$/u.exec(text.slice(Math.max(from, index - 12), index))?.[1]?.toLowerCase();
      if (character !== "." || !previous || !ADDRESS_ABBREVIATIONS.has(previous)) break;
    }
    index += 1;
  }
  const field = FIELD_WORD.exec(text.slice(from, index));
  if (field) index = from + field.index;
  while (index > from && /[\s.,]/.test(text[index - 1])) index -= 1;
  return index;
}

/**
 * Finds street addresses: a chain of Indonesian address parts (Jl./Gg. with a street name, No., Blok, RT/RW, Kel.,
 * Kec., Kab./Kota, a 5-digit postal code) and the rest of a line after a label such as "Alamat:". Parts are joined
 * into one address when they follow each other, so "Jl. Melati No. 5, RT 03/RW 04, Kel. Sukamaju" is one finding.
 *
 * @param text - The text to scan (string)
 * @returns Spans `{start, end}` (array)
 */
export function scanAddresses(text) {
  const parts = [
    ...markerSpans(STREET_ABBREVIATION, text, { needCapital: false, limit: MAX_STREET_TOKENS, strong: true }),
    ...markerSpans(STREET_WORD, text, { needCapital: true, limit: MAX_STREET_TOKENS, strong: true }),
    ...markerSpans(ADMIN_UNIT, text, { needCapital: true, limit: 3, strong: true }),
    ...markerSpans(WEAK_UNIT, text, { needCapital: true, limit: 3, strong: false }),
    ...plainSpans(RT_RW, text, true),
    ...plainSpans(POSTAL_LABEL, text, true),
    ...plainSpans(HOUSE_NUMBER, text, false),
    ...plainSpans(BARE_POSTAL, text, false),
  ];
  const spans = chainSpans(parts, text);
  for (const label of text.matchAll(ADDRESS_LABEL)) {
    const start = label.index + label[0].length;
    const end = labelAddressEnd(text, start);
    if (end - start >= 3) spans.push({ start, end });
  }
  // A label line and the chain inside it are one address.
  const merged = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const previous = merged[merged.length - 1];
    if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}
