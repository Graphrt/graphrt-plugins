/** id-formats operations: map node/tool arguments onto lib/formats.mjs. */
import { invalidInput } from "../lib/errors.mjs";
import { checkNpwp, formatAmount, MAX_BATCH, normalizePhone, parseNik, terbilang } from "../lib/formats.mjs";

function listOf(args, name) {
  const values = [...(args[name] ?? []), ...(args[`${name}_list`] ?? [])];
  if (values.length === 0) throw invalidInput(`Give at least one value in \`${name}\` or \`${name}_list\``);
  if (values.length > MAX_BATCH) throw invalidInput(`At most ${MAX_BATCH} values per call`);
  return values;
}

const batchProperties = (name, singularDescription) => ({
  [name]: { type: "string", description: singularDescription },
  [`${name}_list`]: { type: "array", items: { type: "string" }, maxItems: 1000, description: "Several at once (up to 1000)" },
});
const single = (args, name) => (args[name] === undefined ? [] : [args[name]]);
const collect = (args, name) => ({ [name]: single(args, name), [`${name}_list`]: args[`${name}_list`] });

const spell = {
  name: "terbilang",
  title: "Amount in words (terbilang)",
  description: "Write an amount in Indonesian words for invoices and receipts, e.g. 1250000 becomes \"satu juta dua ratus lima puluh ribu rupiah\"",
  parameters: {
    type: "object",
    properties: {
      amount: { type: "string", description: "Amount as a plain number, up to 2 decimals, e.g. 1250000 or 1250000.50" },
      currency_word: { type: "string", default: "rupiah", description: "Word added after the amount, e.g. rupiah or dolar" },
      include_currency: { type: "boolean", default: true, description: "false to write the number only, without the currency word" },
    },
    required: ["amount"],
  },
  run: async ({ args }) => ({ data: terbilang({ amount: args.amount, currencyWord: args.include_currency ? args.currency_word : "" }) }),
};

const format = {
  name: "format_amount",
  title: "Format an amount as money",
  description: "Format a number as money the way people in a country write it, e.g. 1250000 as \"Rp 1.250.000\" (id-ID) or \"IDR 1,250,000\" (en-US)",
  parameters: {
    type: "object",
    properties: {
      amount: { type: "number", description: "Amount to format" },
      currency: { type: "string", default: "IDR", description: "3-letter currency code, e.g. IDR, USD, SGD" },
      locale: { type: "string", default: "id-ID", description: "Language tag that decides separators, e.g. id-ID or en-US" },
      decimals: { type: "integer", minimum: 0, maximum: 6, default: 0, description: "Decimal places shown" },
    },
    required: ["amount"],
  },
  run: async ({ args }) => ({ data: formatAmount({ amount: args.amount, currency: args.currency, locale: args.locale, decimals: args.decimals }) }),
};

const phone = {
  name: "normalize_phone",
  title: "Clean up phone numbers (+62)",
  description: "Turn phone numbers written any way (0812-3456-7890, +62 812 3456 7890, 62812...) into one clean +62 form and say whether each looks like a valid Indonesian mobile or landline number; checks the format only, not that the number is in use",
  parameters: { type: "object", properties: batchProperties("phone", "One phone number"), required: [] },
  run: async ({ args }) => {
    const results = listOf(collect(args, "phone"), "phone").map(normalizePhone);
    return { data: { count: results.length, valid_count: results.filter((result) => result.valid === true).length, results } };
  },
};

const npwp = {
  name: "check_npwp",
  title: "Check an NPWP number",
  description: "Check that an NPWP has the right format (15 digits, or the new 16 digits) and show it in the standard layout; does not ask the tax office whether it is registered",
  parameters: { type: "object", properties: batchProperties("npwp", "One NPWP number"), required: [] },
  run: async ({ args }) => {
    const results = listOf(collect(args, "npwp"), "npwp").map(checkNpwp);
    return { data: { count: results.length, valid_count: results.filter((result) => result.valid).length, results } };
  },
};

const nik = {
  name: "read_nik",
  title: "Read the structure of a NIK",
  description: "Read the area codes, birth date and gender that are written inside a 16-digit NIK and check they make sense; personal data, so use it only on numbers you are allowed to process, and it does not prove the NIK is issued",
  parameters: { type: "object", properties: batchProperties("nik", "One NIK"), required: [] },
  run: async ({ args }) => {
    const results = listOf(collect(args, "nik"), "nik").map(parseNik);
    return { data: { count: results.length, valid_count: results.filter((result) => result.valid).length, results } };
  },
};

export const formatOperations = [spell, format, phone, npwp, nik];
