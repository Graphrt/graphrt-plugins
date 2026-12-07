/** Matching of two lists of money movements (bank statement vs invoices or ledger). Pure functions, no I/O. */
import { assertFiniteResult, invalidInput } from "./errors.mjs";

export const MAX_ROWS = 5000;
const DAY_MS = 86_400_000;

/** Reads `YYYY-MM-DD` (or a full ISO timestamp) and Indonesian `DD/MM/YYYY` or `DD-MM-YYYY` into a UTC day number. */
export function parseDay(value, label) {
  const text = String(value ?? "").trim();
  let year;
  let month;
  let day;
  let match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(text);
  if (match) [, year, month, day] = match;
  else if ((match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(text))) [, day, month, year] = match;
  else throw invalidInput(`${label}: date \`${text}\` is not understood; write it as 2026-12-31 or 31/12/2026`);
  const date = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const check = new Date(date);
  if (check.getUTCFullYear() !== Number(year) || check.getUTCMonth() !== Number(month) - 1 || check.getUTCDate() !== Number(day)) throw invalidInput(`${label}: date \`${text}\` does not exist`);
  return Math.round(date / DAY_MS);
}

/**
 * Reads an amount: a number, or text such as `1500000`, `1,500,000.50`, `1.500.000,50` or `Rp 1.500.000`.
 * Text where a single separator could be a thousands mark or a decimal mark (`1.500`, `1,500`) is refused.
 */
export function parseAmount(value, label) {
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    throw invalidInput(`\`${label}\` must be a number`);
  }
  const text = String(value ?? "").replace(/^\s*(?:rp|idr)\.?\s*/i, "").replace(/\s+/g, "");
  const sign = text.startsWith("-") || (text.startsWith("(") && text.endsWith(")")) ? -1 : 1;
  const body = text.replace(/^-|^\(|\)$/g, "");
  if (!/^\d[\d.,]*$/.test(body)) throw invalidInput(`\`${label}\` must be an amount such as 1500000.50 or 1.500.000,50`);
  const lastDot = body.lastIndexOf(".");
  const lastComma = body.lastIndexOf(",");
  let normalized;
  if (lastDot >= 0 && lastComma >= 0) {
    const decimalMark = lastDot > lastComma ? "." : ",";
    const thousandsMark = decimalMark === "." ? "," : ".";
    normalized = body.split(thousandsMark).join("").replace(decimalMark, ".");
  } else if (lastDot >= 0 || lastComma >= 0) {
    const mark = lastDot >= 0 ? "." : ",";
    const parts = body.split(mark);
    const lastPart = parts[parts.length - 1];
    if (parts.length > 2 && lastPart.length === 3) normalized = parts.join("");
    else if (parts.length === 2 && lastPart.length !== 3) normalized = `${parts[0]}.${lastPart}`;
    else throw invalidInput(`\`${label}\` \`${text}\` is ambiguous (is "${mark}" a thousands mark or a decimal mark?); write 1500000 or 1500.00`);
  } else normalized = body;
  const number = Number(normalized);
  if (!Number.isFinite(number)) throw invalidInput(`\`${label}\` must be an amount such as 1500000.50 or 1.500.000,50`);
  return sign * number;
}

function referencePattern(reference) {
  if (reference === "") return null;
  const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`);
}

function containsReference(text, pattern) {
  return pattern.test(text);
}

function readRows(rows, name, { needReference }) {
  if (!Array.isArray(rows) || rows.length === 0) throw invalidInput(`\`${name}\` needs at least one row`);
  if (rows.length > MAX_ROWS) throw invalidInput(`\`${name}\` can have at most ${MAX_ROWS} rows; split it by month`);
  return rows.map((row, index) => {
    const label = `${name}[${index}]`;
    if (typeof row !== "object" || row === null) throw invalidInput(`\`${label}\` must be an object with amount and date`);
    const amount = parseAmount(row.amount, `${label}.amount`);
    return {
      index,
      id: row.id === undefined ? `${name}#${index + 1}` : String(row.id),
      amount,
      day: parseDay(row.date, `\`${label}.date\``),
      date: String(row.date),
      text: String(row.description ?? row.reference ?? "").toLowerCase(),
      referenceRegex: needReference ? referencePattern(String(row.reference ?? row.id ?? "").trim().toLowerCase()) : null,
      original: row,
    };
  });
}

// Best first: the smaller amount gap, then the closer date, then input order.
function compareCandidates(left, right) {
  return left.amountGap - right.amountGap
    || left.dayGap - right.dayGap
    || left.bankRow.index - right.bankRow.index
    || left.record.index - right.record.index;
}

/**
 * Matches each bank row to at most one record, best matches first.
 *
 * Score: equal amount (within `amountTolerance`) and a date within `dateWindowDays` are required; a record reference
 * found in the bank description makes the match "confirmed", otherwise it is "likely" and the closest date wins.
 *
 * @param input - `{bank, records, amountTolerance, dateWindowDays, ignoreSign, requireReference}` (object)
 * @returns `{matches, unmatched_bank, unmatched_records, summary}` (object)
 */
export function matchTransactions({ bank, records, amountTolerance, dateWindowDays, ignoreSign, requireReference }) {
  const bankRows = readRows(bank, "bank", { needReference: false });
  const recordRows = readRows(records, "records", { needReference: true });
  const comparable = (amount) => (ignoreSign ? Math.abs(amount) : amount);
  // Pass 1 pairs rows whose reference is in the bank description (best first, globally). Pass 2 walks the remaining
  // bank rows in order and takes the closest unused record by amount, then date. Memory stays small however many rows look alike.
  const usedBank = new Set();
  const usedRecords = new Set();
  const matches = [];
  const addMatch = (bankRow, record, referenceFound, dayGap, amountGap) => {
    usedBank.add(bankRow.index);
    usedRecords.add(record.index);
    matches.push({
      bank_id: bankRow.id,
      record_id: record.id,
      amount: bankRow.amount,
      confidence: referenceFound && amountGap <= amountTolerance ? "confirmed" : dayGap === 0 && amountGap === 0 ? "likely" : "possible",
      reason: `${referenceFound ? "reference found in the bank description" : "no reference in the bank description"}; ${amountGap === 0 ? "same amount" : `amount differs by ${Number(amountGap.toFixed(6))}`}; ${dayGap} day(s) apart`,
      days_apart: dayGap,
      amount_difference: Number(amountGap.toFixed(6)),
    });
  };
  const closeEnough = (bankRow, record) => {
    const amountGap = Math.abs(comparable(bankRow.amount) - comparable(record.amount));
    const dayGap = Math.abs(bankRow.day - record.day);
    return amountGap <= amountTolerance + 1e-9 && dayGap <= dateWindowDays ? { amountGap, dayGap } : null;
  };
  const referenceCandidates = [];
  for (const bankRow of bankRows) {
    for (const record of recordRows) {
      if (record.referenceRegex === null || !containsReference(bankRow.text, record.referenceRegex)) continue;
      const gaps = closeEnough(bankRow, record);
      if (gaps) referenceCandidates.push({ bankRow, record, ...gaps });
    }
  }
  referenceCandidates.sort(compareCandidates);
  for (const candidate of referenceCandidates) {
    if (usedBank.has(candidate.bankRow.index) || usedRecords.has(candidate.record.index)) continue;
    addMatch(candidate.bankRow, candidate.record, true, candidate.dayGap, candidate.amountGap);
  }
  if (!requireReference) {
    for (const bankRow of bankRows) {
      if (usedBank.has(bankRow.index)) continue;
      let best = null;
      for (const record of recordRows) {
        if (usedRecords.has(record.index)) continue;
        const gaps = closeEnough(bankRow, record);
        if (gaps && (best === null || compareCandidates({ ...gaps, bankRow, record }, best) < 0)) best = { bankRow, record, ...gaps };
      }
      if (best) addMatch(bankRow, best.record, false, best.dayGap, best.amountGap);
    }
  }
  const unmatchedBank = bankRows.filter((row) => !usedBank.has(row.index)).map((row) => ({ id: row.id, date: row.date, amount: row.amount, description: row.original.description ?? "" }));
  const unmatchedRecords = recordRows.filter((row) => !usedRecords.has(row.index)).map((row) => ({ id: row.id, date: row.date, amount: row.amount, reference: row.original.reference ?? "" }));
  const sum = (rows) => Number(rows.reduce((total, row) => total + row.amount, 0).toFixed(6));
  return assertFiniteResult({
    matches,
    unmatched_bank: unmatchedBank,
    unmatched_records: unmatchedRecords,
    summary: {
      bank_rows: bankRows.length,
      record_rows: recordRows.length,
      matched: matches.length,
      confirmed: matches.filter((match) => match.confidence === "confirmed").length,
      unmatched_bank_total: sum(unmatchedBank),
      unmatched_records_total: sum(unmatchedRecords),
    },
  });
}

/**
 * Finds rows that look like the same transaction entered twice: same amount and text within a few days.
 *
 * @param input - `{rows, dateWindowDays}` (object)
 * @returns `{groups: [{ids, amount, dates}], duplicate_rows}` (object)
 */
export function findDuplicates({ rows, dateWindowDays }) {
  const parsed = readRows(rows, "rows", { needReference: false });
  const buckets = new Map();
  for (const row of parsed) {
    const key = `${row.amount}|${row.text.replace(/\s+/g, " ").trim()}`;
    buckets.set(key, [...(buckets.get(key) ?? []), row]);
  }
  const groups = [];
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    const ordered = [...bucket].sort((left, right) => left.day - right.day);
    let cluster = [ordered[0]];
    const flush = () => {
      if (cluster.length > 1) groups.push({ ids: cluster.map((row) => row.id), amount: cluster[0].amount, dates: cluster.map((row) => row.date) });
    };
    for (const row of ordered.slice(1)) {
      if (row.day - cluster[0].day <= dateWindowDays) cluster.push(row);
      else {
        flush();
        cluster = [row];
      }
    }
    flush();
  }
  return { groups, duplicate_rows: groups.reduce((total, group) => total + group.ids.length - 1, 0) };
}
