/** reconcile operations: map node/tool arguments onto lib/reconcile.mjs. */
import { findDuplicates, matchTransactions } from "../lib/reconcile.mjs";

const ROW_HELP = 'Rows are objects: bank [{"id": "TRX-1", "date": "2026-12-01", "amount": 1500000, "description": "TRF INV-0042 PT Maju"}], records [{"id": "INV-0042", "date": "2026-11-30", "amount": 1500000, "reference": "INV-0042"}]. Dates as 2026-12-01 or 01/12/2026';

const match = {
  name: "match_transactions",
  title: "Match bank mutations to invoices",
  description: "Reconcile a bank statement with your invoices or ledger: pairs payments with the records that have the same amount, a close date and, when present, the invoice number in the bank description, and lists what is left over on each side",
  parameters: {
    type: "object",
    properties: {
      bank: { type: "array", items: { type: "object" }, maxItems: 5000, description: `Bank statement rows (id, date, amount, description). ${ROW_HELP}` },
      records: { type: "array", items: { type: "object" }, maxItems: 5000, description: "Your invoices or ledger rows (id, date, amount, reference), e.g. from your sales or accounting data" },
      amount_tolerance: { type: "number", minimum: 0, default: 0, description: "Largest difference in amount that still counts as the same, e.g. 2500 for a transfer fee. 0 means exact" },
      date_window_days: { type: "integer", minimum: 0, maximum: 60, default: 5, description: "Largest gap in days between the bank date and the record date" },
      ignore_sign: { type: "boolean", default: true, description: "Compare amounts without + or -, since banks show money out as negative and invoices as positive" },
      require_reference: { type: "boolean", default: false, description: "Only match when the record's reference appears in the bank description (strict)" },
    },
    required: ["bank", "records"],
  },
  run: async ({ args }) => ({
    data: matchTransactions({ bank: args.bank, records: args.records, amountTolerance: args.amount_tolerance, dateWindowDays: args.date_window_days, ignoreSign: args.ignore_sign, requireReference: args.require_reference }),
  }),
};

const duplicates = {
  name: "find_duplicates",
  title: "Find double-entered transactions",
  description: "Find payments or entries that look like the same transaction recorded twice: same amount and description within a few days",
  parameters: {
    type: "object",
    properties: {
      rows: { type: "array", items: { type: "object" }, maxItems: 5000, description: "Rows with id, date, amount and description" },
      date_window_days: { type: "integer", minimum: 0, maximum: 60, default: 3, description: "Entries this many days apart or fewer count as possible duplicates" },
    },
    required: ["rows"],
  },
  run: async ({ args }) => ({ data: findDuplicates({ rows: args.rows, dateWindowDays: args.date_window_days }) }),
};

export const reconcileOperations = [match, duplicates];
