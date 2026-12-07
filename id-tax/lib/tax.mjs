/**
 * Indonesian tax calculators. Pure functions, no I/O.
 *
 * Only rules that are short and stable are built in, each with its legal basis, and every result reports the rate it
 * used so a person can check it. The rate can always be overridden. These are calculators, not tax advice, and they
 * never file or send anything.
 */
import { assertFiniteResult, invalidInput } from "./errors.mjs";

/** PPN rate for goods and services other than luxury goods: 12% on a tax base of 11/12 of the price = 11% effective (UU HPP, PMK 131/2024). */
export const DEFAULT_PPN_PERCENT = 11;
export const MAX_INVOICE_LINES = 500;

/** Withholding kinds with a fixed rate. `surchargeWithoutNpwp`: the rate is doubled when the recipient has no NPWP (UU PPh Pasal 21(5), 23). */
export const WITHHOLDING_KINDS = Object.freeze({
  pph23_services: { percent: 2, basis: "PPh 23 on service fees (UU PPh Pasal 23, PMK 141/2015 list of services)", surchargeWithoutNpwp: true },
  pph23_dividend_interest_royalty: { percent: 15, basis: "PPh 23 on dividends (when not exempt), interest, royalties and prizes (UU PPh Pasal 23)", surchargeWithoutNpwp: true },
  pph4_2_rent_land_building: { percent: 10, basis: "PPh final Pasal 4(2) on rent of land and buildings (PP 34/2017)", surchargeWithoutNpwp: false },
  pph_final_umkm: { percent: 0.5, basis: "PPh final on gross turnover for small businesses (PP 55/2022)", surchargeWithoutNpwp: false },
});
export const UMKM_YEARLY_EXEMPT_TURNOVER = 500_000_000;

/** Rounds half up to whole Rupiah, as tax amounts are paid in whole Rupiah. */
export function roundRupiah(value) {
  return Math.sign(value) * Math.round(Number(Math.abs(value).toPrecision(15)));
}

const LINE_KEYS = ["description", "quantity", "unit_price", "discount_percent", "ppn"];

/** Reads a number that may arrive as text from a workflow template ("2", "1500000"). */
function readNumber(value, label) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) throw invalidInput(`\`${label}\` must be a number`);
  return number;
}

/** Reads true/false that may arrive as text ("false", "0") and refuses anything else. */
function readBoolean(value, fallback, label) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "ya"].includes(text)) return true;
  if (["false", "0", "no", "tidak"].includes(text)) return false;
  throw invalidInput(`\`${label}\` must be true or false`);
}

function requirePercent(name, value) {
  if (!Number.isFinite(value) || value < 0 || value > 100) throw invalidInput(`\`${name}\` must be a percentage between 0 and 100`);
}

/**
 * PPN (VAT) on an amount.
 *
 * @param input - `{amount, amountIncludesTax, ratePercent}` (object)
 * @returns `{tax_base, ppn, total, rate_percent}` in whole Rupiah (object)
 */
export function calculatePpn({ amount, amountIncludesTax, ratePercent }) {
  if (amount < 0) throw invalidInput("`amount` cannot be negative");
  requirePercent("rate_percent", ratePercent);
  const taxBase = amountIncludesTax ? amount / (1 + ratePercent / 100) : amount;
  const roundedBase = roundRupiah(taxBase);
  const ppn = amountIncludesTax ? roundRupiah(amount) - roundedBase : roundRupiah(taxBase * (ratePercent / 100));
  return assertFiniteResult({ tax_base: roundedBase, ppn, total: roundedBase + ppn, rate_percent: ratePercent });
}

/**
 * Tax withheld from a payment.
 *
 * @param input - `{kind, gross, hasNpwp, ratePercent}` (object)
 * @returns `{kind, basis, rate_percent, tax, net_paid_to_recipient, note?}` (object)
 */
export function calculateWithholding({ kind, gross, hasNpwp, ratePercent }) {
  if (gross < 0) throw invalidInput("`gross` cannot be negative");
  const rule = kind === "custom" ? null : WITHHOLDING_KINDS[kind];
  if (kind === "custom") {
    if (ratePercent === undefined) throw invalidInput("`kind` custom needs `rate_percent`");
  } else if (!rule) {
    throw invalidInput(`\`kind\` must be one of ${[...Object.keys(WITHHOLDING_KINDS), "custom"].join(", ")}`);
  }
  const baseRate = ratePercent ?? rule.percent;
  requirePercent("rate_percent", baseRate);
  // A rate you type is used as given; only the built-in PPh 23 rates are doubled for a recipient without NPWP.
  const surcharge = ratePercent === undefined && rule?.surchargeWithoutNpwp && !hasNpwp;
  const rate = surcharge ? baseRate * 2 : baseRate;
  const tax = roundRupiah(gross * (rate / 100));
  return assertFiniteResult({
    kind,
    basis: ratePercent !== undefined ? "Rate given by you" : rule.basis,
    rate_percent: rate,
    tax,
    net_paid_to_recipient: roundRupiah(gross) - tax,
    ...(surcharge ? { note: "The rate is doubled because the recipient has no NPWP" } : {}),
  });
}

/**
 * Final tax (PP 55/2022, 0.5% of gross turnover) for one month, honouring the Rp500 million yearly tax-free turnover
 * of an individual taxpayer: only turnover above it is taxed, counted over the year so far.
 *
 * @param input - `{monthTurnover, turnoverBeforeThisMonth, isIndividual, ratePercent}` (object)
 * @returns `{taxable_turnover, tax, exempt_turnover_left, rate_percent}` (object)
 */
export function calculateUmkmFinalTax({ monthTurnover, turnoverBeforeThisMonth, isIndividual, ratePercent }) {
  if (monthTurnover < 0 || turnoverBeforeThisMonth < 0) throw invalidInput("Turnover cannot be negative");
  requirePercent("rate_percent", ratePercent);
  const exempt = isIndividual ? UMKM_YEARLY_EXEMPT_TURNOVER : 0;
  const taxableBefore = Math.max(0, turnoverBeforeThisMonth - exempt);
  const taxableAfter = Math.max(0, turnoverBeforeThisMonth + monthTurnover - exempt);
  const taxable = taxableAfter - taxableBefore;
  return assertFiniteResult({
    taxable_turnover: roundRupiah(taxable),
    tax: roundRupiah(taxable * (ratePercent / 100)),
    exempt_turnover_left: Math.max(0, exempt - (turnoverBeforeThisMonth + monthTurnover)),
    rate_percent: ratePercent,
    is_individual: isIndividual,
  });
}

/**
 * Totals of an invoice: line amounts, discounts, PPN and an optional withholding the customer will deduct.
 *
 * @param input - `{lines, ppnPercent, pricesIncludePpn, withholdingKind, withholdingHasNpwp}` (object)
 * @returns `{lines, subtotal, discount_total, tax_base, ppn, total, withholding, amount_to_pay}` (object)
 */
export function calculateInvoice({ lines, ppnPercent, pricesIncludePpn, withholdingKind, withholdingHasNpwp }) {
  if (lines.length === 0) throw invalidInput("`lines` needs at least one line");
  if (lines.length > MAX_INVOICE_LINES) throw invalidInput(`\`lines\` can have at most ${MAX_INVOICE_LINES} lines`);
  requirePercent("ppn_percent", ppnPercent);
  let subtotal = 0;
  let discountTotal = 0;
  let taxableBase = 0;
  let exemptBase = 0;
  const computedLines = lines.map((line, index) => {
    const label = `lines[${index}]`;
    if (typeof line !== "object" || line === null) throw invalidInput(`\`${label}\` must be an object with quantity and unit_price`);
    const unknownKeys = Object.keys(line).filter((key) => !LINE_KEYS.includes(key));
    if (unknownKeys.length > 0) throw invalidInput(`\`${label}\` has unknown field ${unknownKeys.map((key) => `\`${key}\``).join(", ")}; use ${LINE_KEYS.join(", ")}`);
    const { description = "" } = line;
    const quantity = readNumber(line.quantity, `${label}.quantity`);
    const unitPrice = readNumber(line.unit_price, `${label}.unit_price`);
    const discountPercent = line.discount_percent === undefined ? 0 : readNumber(line.discount_percent, `${label}.discount_percent`);
    const ppn = readBoolean(line.ppn, true, `${label}.ppn`);
    if (quantity <= 0) throw invalidInput(`\`${label}.quantity\` must be a number above 0`);
    if (unitPrice < 0) throw invalidInput(`\`${label}.unit_price\` must be 0 or more`);
    requirePercent(`${label}.discount_percent`, discountPercent);
    const gross = roundRupiah(quantity * unitPrice);
    const discount = roundRupiah(gross * (discountPercent / 100));
    const net = gross - discount;
    subtotal += gross;
    discountTotal += discount;
    if (!ppn) exemptBase += net;
    else taxableBase += net;
    return { description, quantity, unit_price: unitPrice, discount_percent: discountPercent, line_total: net, ppn_applies: ppn };
  });
  const base = pricesIncludePpn ? roundRupiah(taxableBase / (1 + ppnPercent / 100)) : taxableBase;
  const ppn = pricesIncludePpn ? taxableBase - base : roundRupiah(base * (ppnPercent / 100));
  const taxBase = base + exemptBase;
  const total = taxBase + ppn;
  const withholding = withholdingKind
    ? calculateWithholding({ kind: withholdingKind, gross: base + exemptBase, hasNpwp: withholdingHasNpwp, ratePercent: undefined })
    : null;
  return assertFiniteResult({
    lines: computedLines,
    subtotal,
    discount_total: discountTotal,
    tax_base: taxBase,
    ppn,
    ppn_rate_percent: ppnPercent,
    total,
    withholding,
    amount_to_pay: total - (withholding?.tax ?? 0),
  });
}
