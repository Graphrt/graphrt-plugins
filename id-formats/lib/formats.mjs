/** Indonesian data formats. Pure functions, no I/O. Checks the shape of a value only, never whether it exists. */
import { invalidInput } from "./errors.mjs";

export const MAX_BATCH = 1000;

const ONES = ["", "satu", "dua", "tiga", "empat", "lima", "enam", "tujuh", "delapan", "sembilan", "sepuluh", "sebelas"];
const SCALES = ["", "ribu", "juta", "miliar", "triliun", "kuadriliun"];
const MAX_TERBILANG = 999_999_999_999_999n;

function underThousand(number) {
  if (number < 12) return ONES[number];
  if (number < 20) return `${ONES[number - 10]} belas`;
  if (number < 100) return `${ONES[Math.floor(number / 10)]} puluh${number % 10 ? ` ${ONES[number % 10]}` : ""}`;
  const hundreds = Math.floor(number / 100);
  const rest = number % 100;
  return `${hundreds === 1 ? "seratus" : `${ONES[hundreds]} ratus`}${rest ? ` ${underThousand(rest)}` : ""}`;
}

/**
 * Writes a whole number in Indonesian words ("seratus dua puluh tiga ribu").
 *
 * @param value - Whole number, 0 to 999,999,999,999,999 (bigint)
 * @returns Words (string)
 */
export function wholeNumberToWords(value) {
  if (value === 0n) return "nol";
  const groups = [];
  for (let rest = value; rest > 0n; rest /= 1000n) groups.push(Number(rest % 1000n));
  const parts = [];
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group === 0) continue;
    parts.push(index === 1 && group === 1 ? "seribu" : `${underThousand(group)}${SCALES[index] ? ` ${SCALES[index]}` : ""}`);
  }
  return parts.join(" ");
}

/**
 * Terbilang: an amount in Indonesian words, with the decimals read digit by digit after "koma".
 *
 * @param input - `{amount (number or numeric string), currencyWord}` (object)
 * @returns `{words, text}` (object)
 */
export function terbilang({ amount, currencyWord }) {
  const raw = String(amount).trim();
  const match = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(raw);
  if (!match) throw invalidInput("`amount` must be a plain number with at most 2 decimals, without thousand separators or exponents, e.g. 1250000 or 1250000.50");
  const whole = BigInt(match[2]);
  if (whole > MAX_TERBILANG) throw invalidInput("`amount` is too large to write out (limit: just under 1 quadrillion)");
  let words = wholeNumberToWords(whole);
  const decimals = match[3] && /[1-9]/.test(match[3]) ? match[3].padEnd(2, "0") : "";
  if (decimals) words += ` koma ${[...decimals.replace(/0+$/, "")].map((digit) => (digit === "0" ? "nol" : ONES[Number(digit)])).join(" ")}`;
  if (match[1] && whole + (decimals ? 1n : 0n) > 0n) words = `minus ${words}`;
  return { words, text: currencyWord ? `${words} ${currencyWord}` : words };
}

/**
 * Formats an amount as money with Intl.
 *
 * @param input - `{amount, currency, locale, decimals}` (object)
 * @returns `{formatted, amount, currency, locale}` (object)
 */
export function formatAmount({ amount, currency, locale, decimals }) {
  let formatter;
  if (Intl.NumberFormat.supportedLocalesOf([locale]).length === 0) throw invalidInput(`\`locale\` \`${locale}\` is not available; use a language tag such as id-ID or en-US`);
  try {
    formatter = new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  } catch {
    throw invalidInput("`currency` must be a 3-letter code such as IDR or USD, and `locale` a language tag such as id-ID or en-US");
  }
  return { formatted: formatter.format(amount).replace(/\u00a0/g, " "), amount, currency: currency.toUpperCase(), locale };
}

/**
 * Normalizes one phone number to E.164 and says how sure we are that it is valid for Indonesia.
 *
 * @param input - Raw text such as "0812-3456-7890", "+62 812 3456 7890" or "(021) 555 1234" (string)
 * @returns `{input, e164, valid, type, reason?}` (object)
 */
export function normalizePhone(input) {
  const original = String(input);
  if (original.trim() === "") return { input: original, e164: null, valid: false, type: "unknown", reason: "The phone number is empty" };
  let digitsOnly = original.replace(/[\s().-]/g, "");
  if (digitsOnly.startsWith("00")) digitsOnly = `+${digitsOnly.slice(2)}`;
  if (!/^\+?\d+$/.test(digitsOnly)) return { input: original, e164: null, valid: false, type: "unknown", reason: "Contains characters that are not digits, spaces, dashes or brackets" };
  let national;
  if (digitsOnly.startsWith("+62")) national = digitsOnly.slice(3);
  else if (digitsOnly.startsWith("62")) national = digitsOnly.slice(2);
  else if (digitsOnly.startsWith("0")) national = digitsOnly.slice(1);
  else if (digitsOnly.startsWith("+")) return { input: original, e164: digitsOnly, valid: null, type: "foreign", reason: "Not an Indonesian number; only its shape was kept" };
  else national = digitsOnly;
  national = national.replace(/^0+/, "");
  if (national.startsWith("8")) {
    const valid = national.length >= 9 && national.length <= 12;
    return { input: original, e164: `+62${national}`, valid, type: "mobile", ...(valid ? {} : { reason: `A mobile number has 9 to 12 digits after 62, this has ${national.length}` }) };
  }
  if (/^[2-7]/.test(national)) {
    const valid = national.length >= 7 && national.length <= 11;
    return { input: original, e164: `+62${national}`, valid, type: "landline", ...(valid ? {} : { reason: `A landline has 7 to 11 digits after 62 including the area code, this has ${national.length}` }) };
  }
  return { input: original, e164: null, valid: false, type: "unknown", reason: "Does not start like an Indonesian mobile (08..) or landline (area code) number" };
}

/**
 * Checks the shape of an NPWP: the old 15 digits or the new 16 digits (NIK or the 0 + 15 digits form).
 *
 * @param input - Raw NPWP text (string)
 * @returns `{input, valid, format, formatted?, reason?}` (object)
 */
export function checkNpwp(input) {
  const original = String(input);
  const digits = original.replace(/[\s.\-]/g, "");
  if (!/^\d+$/.test(digits)) return { input: original, valid: false, format: "unknown", reason: "An NPWP has digits only (dots, dashes and spaces are fine)" };
  if (/^0+$/.test(digits)) return { input: original, valid: false, format: "unknown", reason: "An NPWP of only zeros is not a real number" };
  if (digits.length === 15) {
    const formatted = `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}.${digits.slice(8, 9)}-${digits.slice(9, 12)}.${digits.slice(12)}`;
    return { input: original, valid: true, format: "npwp_15", formatted, as_16_digits: `0${digits}` };
  }
  if (digits.length === 16) return { input: original, valid: true, format: "npwp_16", formatted: digits };
  return { input: original, valid: false, format: "unknown", reason: `An NPWP has 15 or 16 digits, this has ${digits.length}` };
}

/**
 * Reads the structure of a 16-digit NIK: area codes, birth date and gender. Does not prove the person exists.
 *
 * @param input - Raw NIK text (string)
 * @returns `{valid, province_code, regency_code, district_code, birth_date, gender, sequence, reason?}` (object)
 */
export function parseNik(input) {
  const original = String(input);
  const digits = original.replace(/[\s.\-]/g, "");
  if (!/^\d+$/.test(digits)) return { input: original, valid: false, reason: "A NIK has digits only (spaces, dots and dashes are fine); check for a letter such as O instead of 0" };
  if (digits.length !== 16) return { input: original, valid: false, reason: `A NIK has exactly 16 digits, this has ${digits.length}` };
  const rawDay = Number(digits.slice(6, 8));
  const female = rawDay > 40;
  const day = female ? rawDay - 40 : rawDay;
  const month = Number(digits.slice(8, 10));
  const twoDigitYear = Number(digits.slice(10, 12));
  const currentTwoDigits = new Date().getUTCFullYear() % 100;
  const year = twoDigitYear <= currentTwoDigits ? 2000 + twoDigitYear : 1900 + twoDigitYear;
  const date = new Date(Date.UTC(year, month - 1, day));
  const dateOk = month >= 1 && month <= 12 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  const areaOk = Number(digits.slice(0, 2)) > 0 && Number(digits.slice(2, 4)) > 0 && Number(digits.slice(4, 6)) > 0;
  const base = {
    input: original,
    province_code: digits.slice(0, 2),
    regency_code: digits.slice(0, 4),
    district_code: digits.slice(0, 6),
    gender: female ? "female" : "male",
    sequence: digits.slice(12),
  };
  if (!dateOk) return { valid: false, ...base, reason: "The birth date inside this NIK does not exist" };
  if (date.getTime() > Date.now()) return { valid: false, ...base, reason: "The birth date inside this NIK is in the future" };
  if (!areaOk) return { valid: false, ...base, reason: "The area code inside this NIK is not valid" };
  return { valid: true, ...base, birth_date: date.toISOString().slice(0, 10), note: "The two-digit year is read as 19xx or 20xx so the date is not in the future; the check is on shape only and does not prove the NIK is issued" };
}
