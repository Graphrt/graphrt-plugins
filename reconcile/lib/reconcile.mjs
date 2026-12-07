/** Matching of two lists of money movements (bank statement vs invoices or ledger). Pure functions, no I/O. */
import { invalidInput } from "./errors.mjs";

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

function readRows(rows, name, { needReference }) {
  if (!Array.isArray(rows) || rows.length === 0) throw invalidInput(`\`${name}\` needs at least one row`);
  if (rows.length > MAX_ROWS) throw invalidInput(`\`${name}\` can have at most ${MAX_ROWS} rows; split it by month`);
  return rows.map((row, index) => {
    const label = `${name}[${index}]`;
    if (typeof row !== "object" || row === null) throw invalidInput(`\`${label}\` must be an object with amount and date`);
    const amount = typeof row.amount === "string" ? Number(row.amount.replace(/,/g, "")) : row.amount;
    if (!Number.isFinite(amount)) throw invalidInput(`\`${label}.amount\` must be a number`);
    return {
      index,
      id: row.id === undefined ? `${name}#${index + 1}` : String(row.id),
      amount,
      day: parseDay(row.date, `\`${label}.date\``),
      date: String(row.date),
      text: String(row.description ?? row.reference ?? "").toLowerCase(),
      reference: needReference && row.reference ? String(row.reference).toLowerCase() : "",
      original: row,
    };
  });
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
  const candidates = [];
  for (const bankRow of bankRows) {
    for (const record of recordRows) {
      if (Math.abs(comparable(bankRow.amount) - comparable(record.amount)) > amountTolerance + 1e-9) continue;
      const dayGap = Math.abs(bankRow.day - record.day);
      if (dayGap > dateWindowDays) continue;
      const referenceFound = record.reference !== "" && bankRow.text.includes(record.reference);
      if (requireReference && !referenceFound) continue;
      const amountGap = Math.abs(comparable(bankRow.amount) - comparable(record.amount));
      candidates.push({ bankRow, record, referenceFound, dayGap, amountGap, score: (referenceFound ? 1000 : 0) - dayGap * 10 - amountGap });
    }
  }
  candidates.sort((left, right) => right.score - left.score || left.bankRow.index - right.bankRow.index || left.record.index - right.record.index);
  const usedBank = new Set();
  const usedRecords = new Set();
  const matches = [];
  for (const candidate of candidates) {
    if (usedBank.has(candidate.bankRow.index) || usedRecords.has(candidate.record.index)) continue;
    usedBank.add(candidate.bankRow.index);
    usedRecords.add(candidate.record.index);
    matches.push({
      bank_id: candidate.bankRow.id,
      record_id: candidate.record.id,
      amount: candidate.bankRow.amount,
      confidence: candidate.referenceFound ? "confirmed" : candidate.dayGap === 0 && candidate.amountGap === 0 ? "likely" : "possible",
      reason: candidate.referenceFound ? "amount, date and reference all agree" : `same amount, ${candidate.dayGap} day(s) apart, no reference in the bank description`,
      days_apart: candidate.dayGap,
      amount_difference: Number(candidate.amountGap.toFixed(6)),
    });
  }
  const unmatchedBank = bankRows.filter((row) => !usedBank.has(row.index)).map((row) => ({ id: row.id, date: row.date, amount: row.amount, description: row.original.description ?? "" }));
  const unmatchedRecords = recordRows.filter((row) => !usedRecords.has(row.index)).map((row) => ({ id: row.id, date: row.date, amount: row.amount, reference: row.original.reference ?? "" }));
  const sum = (rows) => Number(rows.reduce((total, row) => total + row.amount, 0).toFixed(6));
  return {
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
  };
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
      if (row.day - cluster[cluster.length - 1].day <= dateWindowDays) cluster.push(row);
      else {
        flush();
        cluster = [row];
      }
    }
    flush();
  }
  return { groups, duplicate_rows: groups.reduce((total, group) => total + group.ids.length - 1, 0) };
}
