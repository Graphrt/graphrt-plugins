/** id-tax operations: map node/tool arguments onto lib/tax.mjs. */
import { calculateInvoice, calculatePpn, calculateUmkmFinalTax, calculateWithholding, DEFAULT_PPN_PERCENT, WITHHOLDING_KINDS } from "../lib/tax.mjs";

const KIND_LIST = [...Object.keys(WITHHOLDING_KINDS), "custom"];

const ppn = {
  name: "calculate_ppn",
  title: "PPN (VAT) on an amount",
  description: "PPN on a price: the tax base, the PPN and the total, from a price without PPN or a price that already includes it (default effective rate 11% for non-luxury goods and services)",
  parameters: {
    type: "object",
    properties: {
      amount: { type: "number", minimum: 0, description: "Price in Rupiah" },
      amount_includes_tax: { type: "boolean", default: false, description: "true when the price already includes PPN (harga sudah termasuk PPN)" },
      rate_percent: { type: "number", minimum: 0, maximum: 100, default: DEFAULT_PPN_PERCENT, description: "Effective PPN rate in percent. 11 for most goods and services (12% on a tax base of 11/12); use 12 for luxury goods" },
    },
    required: ["amount"],
  },
  run: async ({ args }) => ({ data: calculatePpn({ amount: args.amount, amountIncludesTax: args.amount_includes_tax, ratePercent: args.rate_percent }) }),
};

const withholding = {
  name: "calculate_withholding",
  title: "Tax withheld from a payment (PPh 23, PPh 4(2), final)",
  description: "The income tax to withhold from a payment, and the net amount the recipient gets: PPh 23 on services (2%) or on dividends, interest, royalties and prizes (15%), PPh 4(2) on rent of land and buildings (10%), PPh final for small businesses (0.5%), or your own rate",
  parameters: {
    type: "object",
    properties: {
      kind: { type: "string", enum: KIND_LIST, description: "What is being paid: pph23_services, pph23_dividend_interest_royalty, pph4_2_rent_land_building, pph_final_umkm, or custom with your own rate_percent" },
      gross: { type: "number", minimum: 0, description: "Payment before tax, without PPN, in Rupiah" },
      has_npwp: { type: "boolean", default: true, description: "false when the recipient has no NPWP: PPh 23 is then 100% higher" },
      rate_percent: { type: "number", minimum: 0, maximum: 100, description: "Overrides the built-in rate; required for kind custom" },
    },
    required: ["kind", "gross"],
  },
  run: async ({ args }) => ({ data: calculateWithholding({ kind: args.kind, gross: args.gross, hasNpwp: args.has_npwp, ratePercent: args.rate_percent }) }),
};

const umkm = {
  name: "umkm_final_tax",
  title: "Monthly final tax for a small business (0.5% of turnover)",
  description: "The PPh final (PP 55/2022) due for one month from gross turnover, with the Rp500 million yearly tax-free turnover of an individual taxpayer counted over the year so far",
  parameters: {
    type: "object",
    properties: {
      month_turnover: { type: "number", minimum: 0, description: "Gross turnover (omzet) of this month in Rupiah" },
      turnover_before_this_month: { type: "number", minimum: 0, default: 0, description: "Gross turnover from January up to last month, same year" },
      is_individual: { type: "boolean", default: true, description: "true for an individual (orang pribadi), who gets the Rp500 million tax-free; false for a company, CV or cooperative" },
      rate_percent: { type: "number", minimum: 0, maximum: 100, default: 0.5, description: "Final tax rate in percent" },
    },
    required: ["month_turnover"],
  },
  run: async ({ args }) => ({ data: calculateUmkmFinalTax({ monthTurnover: args.month_turnover, turnoverBeforeThisMonth: args.turnover_before_this_month, isIndividual: args.is_individual, ratePercent: args.rate_percent }) }),
};

const invoice = {
  name: "invoice_totals",
  title: "Invoice totals with PPN",
  description: "Add up an invoice: line totals with discounts, subtotal, PPN, total, and optionally the tax the customer withholds and the amount they actually pay",
  parameters: {
    type: "object",
    properties: {
      lines: {
        type: "array",
        items: { type: "object" },
        maxItems: 500,
        description: 'Lines: [{"description": "Konsultasi", "quantity": 2, "unit_price": 1500000, "discount_percent": 10, "ppn": true}]; set ppn to false for a line without PPN',
      },
      ppn_percent: { type: "number", minimum: 0, maximum: 100, default: DEFAULT_PPN_PERCENT, description: "Effective PPN rate in percent" },
      prices_include_ppn: { type: "boolean", default: false, description: "true when the unit prices already include PPN" },
      withholding_kind: { type: "string", enum: Object.keys(WITHHOLDING_KINDS), description: "Tax the customer will withhold from the payment, if any (rate from calculate_withholding)" },
      withholding_has_npwp: { type: "boolean", default: true, description: "false when you have no NPWP (PPh 23 doubles)" },
    },
    required: ["lines"],
  },
  run: async ({ args }) => ({
    data: calculateInvoice({ lines: args.lines, ppnPercent: args.ppn_percent, pricesIncludePpn: args.prices_include_ppn, withholdingKind: args.withholding_kind, withholdingHasNpwp: args.withholding_has_npwp }),
  }),
};

export const taxOperations = [ppn, withholding, umkm, invoice];
