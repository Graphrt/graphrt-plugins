/** kpi-analytics operations: map node/tool arguments onto lib/kpi.mjs. */
import { abcAnalysis, comparePeriods, findAnomalies, summarizeSeries, targetStatus } from "../lib/kpi.mjs";

const DECIMALS = { type: "integer", minimum: 0, maximum: 6, default: 2, description: "Decimal places in results" };
const HIGHER = { type: "boolean", default: true, description: "true when a bigger number is good (sales); false when smaller is good (costs, complaints)" };

const compare = {
  name: "compare_periods",
  title: "This period vs another",
  description: "Compare this month (or week, or year) with last month or the same month last year: the change, the percentage and whether it is better or worse",
  parameters: {
    type: "object",
    properties: {
      current: { type: "number", description: "This period's number" },
      previous: { type: "number", description: "The number to compare with" },
      higher_is_better: HIGHER,
      decimals: DECIMALS,
    },
    required: ["current", "previous"],
  },
  run: async ({ args }) => ({ data: comparePeriods({ current: args.current, previous: args.previous, higherIsBetter: args.higher_is_better, decimals: args.decimals }) }),
};

const target = {
  name: "target_status",
  title: "Are we on target? (green, amber, red)",
  description: "Actual against target (0 or more) as a percentage with a green, amber or red light, and optionally whether you are ahead of pace part-way through the period",
  parameters: {
    type: "object",
    properties: {
      actual: { type: "number", description: "What you have so far" },
      target: { type: "number", description: "The goal for the whole period" },
      higher_is_better: HIGHER,
      green_at_percent: { type: "number", minimum: 0, maximum: 1000, default: 100, description: "Attainment at or above this is green" },
      amber_at_percent: { type: "number", minimum: 0, maximum: 1000, default: 80, description: "Attainment at or above this (and below green) is amber; lower is red" },
      elapsed_percent: { type: "number", description: "How much of the period has passed (e.g. 40 on day 12 of 30); adds pace and a projection" },
      decimals: DECIMALS,
    },
    required: ["actual", "target"],
  },
  run: async ({ args }) => ({ data: targetStatus({ actual: args.actual, target: args.target, higherIsBetter: args.higher_is_better, greenAtPercent: args.green_at_percent, amberAtPercent: args.amber_at_percent, elapsedPercent: args.elapsed_percent, decimals: args.decimals }) }),
};

const summary = {
  name: "summarize_series",
  title: "Summarize a list of numbers",
  description: "Total, average, middle value, lowest, highest, spread and the change between each period for a list of numbers such as daily or monthly sales",
  parameters: {
    type: "object",
    properties: {
      values: { type: "array", items: { type: "number" }, maxItems: 20000, description: "Numbers in time order, oldest first" },
      decimals: DECIMALS,
    },
    required: ["values"],
  },
  run: async ({ args }) => ({ data: summarizeSeries({ values: args.values, decimals: args.decimals }) }),
};

const anomalies = {
  name: "find_anomalies",
  title: "Find unusual numbers",
  description: "Spot numbers that stand out from the rest, such as a sudden drop in daily sales or a spike in refunds, and say whether each is unusually high or low",
  parameters: {
    type: "object",
    properties: {
      values: { type: "array", items: { type: "number" }, maxItems: 20000, description: "Numbers in time order, at least 4" },
      method: { type: "string", enum: ["iqr", "zscore"], default: "iqr", description: "iqr: robust to outliers (default). zscore: distance from the average of the other numbers in standard deviations" },
      threshold: { type: "number", minimum: 0.5, maximum: 10, description: "How far out counts as unusual. Default 1.5 for iqr and 3 for zscore" },
    },
    required: ["values"],
  },
  run: async ({ args }) => ({ data: findAnomalies({ values: args.values, method: args.method, threshold: args.threshold ?? (args.method === "zscore" ? 3 : 1.5) }) }),
};

const abc = {
  name: "abc_analysis",
  title: "Which items matter most (ABC / Pareto)",
  description: "Rank products, customers or costs by value and label them A (the few that make most of the money), B or C (the long tail)",
  parameters: {
    type: "object",
    properties: {
      items: { type: "array", items: { type: "object" }, maxItems: 20000, description: 'Items: [{"name": "Kopi Susu", "value": 4200000}, ...] where value is revenue, profit or cost' },
      a_percent: { type: "number", minimum: 1, maximum: 99, default: 80, description: "Items making up the first this-many percent of the total are class A" },
      b_percent: { type: "number", minimum: 2, maximum: 100, default: 95, description: "Up to this cumulative percent is class B, the rest C" },
      decimals: DECIMALS,
    },
    required: ["items"],
  },
  run: async ({ args }) => ({ data: abcAnalysis({ items: args.items, aPercent: args.a_percent, bPercent: args.b_percent, decimals: args.decimals }) }),
};

export const kpiOperations = [compare, target, summary, anomalies, abc];
