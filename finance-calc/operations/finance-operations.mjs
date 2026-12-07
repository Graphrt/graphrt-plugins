/** finance-calc operations: thin wrappers that map node/tool arguments onto lib/finance.mjs. */
import { buildLoanSchedule, computeBreakEven, computeGrowth, computeMargin, computeRunway, evaluateCashFlows } from "../lib/finance.mjs";

const DECIMALS = { type: "integer", minimum: 0, maximum: 6, default: 0, description: "Decimal places in results: 0 for Rupiah, 2 for most other currencies" };

const loanSchedule = {
  name: "loan_schedule",
  title: "Loan installments",
  description: "Monthly installment, total interest and the full repayment schedule of a loan (annuity, flat or declining principal); also shows the real yearly cost of a flat-rate loan",
  parameters: {
    type: "object",
    properties: {
      principal: { type: "number", maximum: 1e13, description: "Loan amount, e.g. 50000000" },
      annual_rate_percent: { type: "number", minimum: 0, maximum: 500, description: "Interest per year in percent, e.g. 12" },
      term_months: { type: "integer", minimum: 1, maximum: 600, description: "Number of monthly installments, e.g. 36" },
      method: { type: "string", enum: ["annuity", "flat", "declining_principal"], default: "annuity", description: "annuity: equal installments, interest on the remaining balance (typical bank loan or KPR). flat: interest on the full amount every month (typical motorbike or consumer credit). declining_principal: equal principal, falling installments" },
      include_schedule: { type: "boolean", default: true, description: "Return every month; set false for the summary only" },
      decimals: DECIMALS,
    },
    required: ["principal", "annual_rate_percent", "term_months"],
  },
  run: async ({ args }) => {
    const result = buildLoanSchedule({ principal: args.principal, annualRatePercent: args.annual_rate_percent, termMonths: args.term_months, method: args.method, decimals: args.decimals });
    const { schedule, ...summary } = result;
    return { data: args.include_schedule ? result : summary };
  },
};

const priceMargin = {
  name: "price_margin",
  title: "Price, margin and markup",
  description: "From the cost and one of selling price, margin % or markup %, work out the other two and the profit per unit (margin is on the price, markup is on the cost)",
  parameters: {
    type: "object",
    properties: {
      cost: { type: "number", minimum: 0, description: "Cost per unit (what it costs you)" },
      price: { type: "number", description: "Selling price; give this to find the margin and markup" },
      margin_percent: { type: "number", description: "Wanted profit as % of the selling price; give this to find the price" },
      markup_percent: { type: "number", description: "Wanted profit as % of the cost; give this to find the price" },
      decimals: DECIMALS,
    },
    required: ["cost"],
  },
  run: async ({ args }) => ({ data: computeMargin({ cost: args.cost, price: args.price, marginPercent: args.margin_percent, markupPercent: args.markup_percent, decimals: args.decimals }) }),
};

const breakEven = {
  name: "break_even",
  title: "Break-even point",
  description: "How many units you must sell to cover fixed costs (or to reach a profit target), and the revenue that needs",
  parameters: {
    type: "object",
    properties: {
      fixed_costs: { type: "number", minimum: 0, description: "Costs per period that do not depend on volume: rent, salaries, subscriptions" },
      price_per_unit: { type: "number", minimum: 0, description: "Selling price per unit" },
      variable_cost_per_unit: { type: "number", minimum: 0, description: "Cost that grows with each unit: materials, packaging, fees" },
      target_profit: { type: "number", minimum: 0, default: 0, description: "Profit you want on top of covering costs (0 for plain break-even)" },
      decimals: DECIMALS,
    },
    required: ["fixed_costs", "price_per_unit", "variable_cost_per_unit"],
  },
  run: async ({ args }) => ({ data: computeBreakEven({ fixedCosts: args.fixed_costs, pricePerUnit: args.price_per_unit, variableCostPerUnit: args.variable_cost_per_unit, targetProfit: args.target_profit, decimals: args.decimals }) }),
};

const evaluateInvestment = {
  name: "evaluate_investment",
  title: "Is this investment worth it? (NPV, IRR, payback)",
  description: "Net present value, internal rate of return and payback time of a list of cash flows, the first being the money put in (negative)",
  parameters: {
    type: "object",
    properties: {
      cash_flows: { type: "array", items: { type: "number" }, maxItems: 1200, description: "Cash flow per period starting at period 0, e.g. [-100000000, 30000000, 40000000, 50000000]" },
      discount_rate_percent: { type: "number", default: 10, description: "Your required return per period in percent (10 if you leave it out; the result shows the rate used)" },
      decimals: DECIMALS,
    },
    required: ["cash_flows"],
  },
  run: async ({ args }) => ({ data: evaluateCashFlows({ cashFlows: args.cash_flows, discountRatePercent: args.discount_rate_percent, decimals: args.decimals }) }),
};

const cashRunway = {
  name: "cash_runway",
  title: "Cash runway",
  description: "How many months the cash on hand lasts at the current monthly expenses and revenue, with a healthy, watch or critical rating",
  parameters: {
    type: "object",
    properties: {
      cash: { type: "number", minimum: 0, description: "Cash and bank balance now" },
      monthly_expenses: { type: "number", minimum: 0, description: "Total expenses per month" },
      monthly_revenue: { type: "number", minimum: 0, default: 0, description: "Cash coming in per month" },
      decimals: DECIMALS,
    },
    required: ["cash", "monthly_expenses"],
  },
  run: async ({ args }) => ({ data: computeRunway({ cash: args.cash, monthlyExpenses: args.monthly_expenses, monthlyRevenue: args.monthly_revenue, decimals: args.decimals }) }),
};

const compoundGrowth = {
  name: "compound_growth",
  title: "Growth rate or future value",
  description: "Future value of an amount growing at a fixed rate, or the compound annual growth rate (CAGR) between a start and an end value",
  parameters: {
    type: "object",
    properties: {
      start_value: { type: "number", description: "Starting value" },
      end_value: { type: "number", description: "End value; give this to find the growth rate per period" },
      rate_percent: { type: "number", description: "Growth per period in percent; give this to find the end value" },
      periods: { type: "number", minimum: 0, maximum: 1000, description: "Number of periods (years, months, ...)" },
      decimals: DECIMALS,
    },
    required: ["start_value", "periods"],
  },
  run: async ({ args }) => ({ data: computeGrowth({ startValue: args.start_value, endValue: args.end_value, ratePercent: args.rate_percent, periods: args.periods, decimals: args.decimals }) }),
};

export const financeOperations = [loanSchedule, priceMargin, breakEven, evaluateInvestment, cashRunway, compoundGrowth];
