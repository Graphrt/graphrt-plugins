/**
 * Pure money maths. No I/O. Amounts are plain numbers in one currency; results are rounded to `decimals`
 * (0 for Rupiah, 2 for most other currencies).
 */
import { assertFiniteResult, invalidInput } from "./errors.mjs";

export const MAX_SCHEDULE_ROWS = 600;
const MAX_CASH_FLOWS = 1200;

/** Rounds half away from zero to `decimals` places, avoiding binary artefacts such as 1.005. */
export function roundMoney(value, decimals) {
  const factor = 10 ** decimals;
  const scaled = Math.abs(value) * factor;
  const rounded = Math.round(Number(`${scaled.toPrecision(15)}`));
  return (Math.sign(value) * rounded) / factor;
}

function requireFinite(name, value) {
  if (!Number.isFinite(value)) throw invalidInput(`\`${name}\` must be a number`);
}

/**
 * Builds a loan repayment schedule.
 *
 * Methods: `annuity` (equal monthly payment, interest on the remaining balance), `flat` (interest on the original
 * amount for every month, common in consumer credit), `declining_principal` (equal principal, shrinking interest).
 * The last payment absorbs rounding so the principal repaid is exactly the loan amount.
 *
 * @param input - `{principal, annualRatePercent, termMonths, method, decimals}` (object)
 * @returns `{method, payment_first, payment_last, total_paid, total_interest, effective_annual_rate_percent?, schedule}` (object)
 */
export function buildLoanSchedule({ principal, annualRatePercent, termMonths, method, decimals }) {
  if (principal <= 0) throw invalidInput("`principal` must be more than 0");
  if (annualRatePercent < 0) throw invalidInput("`annual_rate_percent` cannot be negative");
  if (termMonths > MAX_SCHEDULE_ROWS) throw invalidInput(`\`term_months\` can be at most ${MAX_SCHEDULE_ROWS}`);
  const monthlyRate = annualRatePercent / 100 / 12;
  const rows = [];
  let balance = principal;
  const annuityPayment = monthlyRate === 0 ? principal / termMonths : (principal * monthlyRate) / (1 - (1 + monthlyRate) ** -termMonths);
  for (let month = 1; month <= termMonths; month += 1) {
    const isLast = month === termMonths;
    let interest;
    let principalPart;
    if (method === "flat") {
      interest = roundMoney(principal * monthlyRate, decimals);
      principalPart = isLast ? balance : Math.min(balance, roundMoney(principal / termMonths, decimals));
    } else if (method === "declining_principal") {
      interest = roundMoney(balance * monthlyRate, decimals);
      principalPart = isLast ? balance : Math.min(balance, roundMoney(principal / termMonths, decimals));
    } else {
      interest = roundMoney(balance * monthlyRate, decimals);
      principalPart = isLast ? balance : Math.min(balance, roundMoney(roundMoney(annuityPayment, decimals) - interest, decimals));
    }
    balance = roundMoney(balance - principalPart, decimals);
    rows.push({ month, payment: roundMoney(principalPart + interest, decimals), principal: principalPart, interest, balance });
  }
  const totalInterest = roundMoney(rows.reduce((sum, row) => sum + row.interest, 0), decimals);
  const summary = {
    method,
    payment_first: rows[0].payment,
    payment_last: rows[rows.length - 1].payment,
    total_paid: roundMoney(principal + totalInterest, decimals),
    total_interest: totalInterest,
  };
  const monthlyIrr = findIrr([-principal, ...rows.map((row) => row.payment)]);
  return assertFiniteResult({ ...summary, effective_annual_rate_percent: monthlyIrr === null ? null : roundMoney(((1 + monthlyIrr) ** 12 - 1) * 100, 2), schedule: rows });
}

/**
 * Margin and markup. Margin is profit as a share of the selling price; markup is profit as a share of the cost.
 *
 * @param input - `{cost, price?, marginPercent?, markupPercent?, decimals}`, exactly one of the last three (object)
 * @returns `{cost, price, profit, margin_percent, markup_percent}` (object)
 */
export function computeMargin({ cost, price, marginPercent, markupPercent, decimals }) {
  const given = [price, marginPercent, markupPercent].filter((value) => value !== undefined);
  if (given.length !== 1) throw invalidInput("Give exactly one of `price`, `margin_percent` or `markup_percent`");
  if (cost < 0) throw invalidInput("`cost` cannot be negative");
  let sellingPrice = price;
  if (marginPercent !== undefined) {
    if (marginPercent >= 100) throw invalidInput("`margin_percent` must be below 100: profit cannot be the whole price");
    sellingPrice = cost / (1 - marginPercent / 100);
  } else if (markupPercent !== undefined) {
    sellingPrice = cost * (1 + markupPercent / 100);
  }
  if (sellingPrice <= 0) throw invalidInput("The selling price must be more than 0");
  const profit = sellingPrice - cost;
  return assertFiniteResult({
    cost: roundMoney(cost, decimals),
    price: roundMoney(sellingPrice, decimals),
    profit: roundMoney(profit, decimals),
    margin_percent: roundMoney((profit / sellingPrice) * 100, 2),
    markup_percent: cost === 0 ? null : roundMoney((profit / cost) * 100, 2),
  });
}

/**
 * Break-even volume.
 *
 * @param input - `{fixedCosts, pricePerUnit, variableCostPerUnit, targetProfit, decimals}` (object)
 * @returns `{contribution_per_unit, contribution_margin_percent, units, units_rounded_up, revenue}` (object)
 */
export function computeBreakEven({ fixedCosts, pricePerUnit, variableCostPerUnit, targetProfit, decimals }) {
  if (fixedCosts < 0 || targetProfit < 0) throw invalidInput("`fixed_costs` and `target_profit` cannot be negative");
  const contribution = pricePerUnit - variableCostPerUnit;
  if (contribution <= 0) throw invalidInput("Each unit sells for no more than it costs to make, so the business can never break even; raise the price or cut `variable_cost_per_unit`");
  const units = (fixedCosts + targetProfit) / contribution;
  const unitsRoundedUp = Math.ceil(Number(units.toPrecision(12)));
  return assertFiniteResult({
    contribution_per_unit: roundMoney(contribution, decimals),
    contribution_margin_percent: roundMoney((contribution / pricePerUnit) * 100, 2),
    units: roundMoney(units, 2),
    units_rounded_up: unitsRoundedUp,
    revenue: roundMoney(unitsRoundedUp * pricePerUnit, decimals),
  });
}

function presentValue(rate, flows) {
  return flows.reduce((sum, flow, period) => sum + flow / (1 + rate) ** period, 0);
}

/**
 * Internal rate of return per period by bisection between -99% and 1,000,000%; null when no rate zeroes the value.
 *
 * @param flows - Cash flows, first one usually negative (number[])
 * @returns Rate per period as a fraction, or null (number | null)
 */
export function findIrr(flows) {
  if (!flows.some((flow) => flow > 0) || !flows.some((flow) => flow < 0)) return null;
  const highBound = 10000;
  const highValue = presentValue(highBound, flows);
  // The lower end must give a finite value: at -99% a long list of flows overflows, so step towards -100% only as needed.
  for (const start of [-0.5, -0.9, -0.99]) {
    let low = start;
    let high = highBound;
    let lowValue = presentValue(low, flows);
    if (!Number.isFinite(lowValue) || lowValue * highValue > 0) continue;
    for (let step = 0; step < 300; step += 1) {
      const middle = (low + high) / 2;
      const middleValue = presentValue(middle, flows);
      if (middleValue * lowValue > 0) {
        low = middle;
        lowValue = middleValue;
      } else {
        high = middle;
      }
    }
    return (low + high) / 2;
  }
  return null;
}

/**
 * NPV, IRR and payback of a list of cash flows (period 0 first, usually the investment as a negative number).
 *
 * @param input - `{cashFlows, discountRatePercent, decimals}` (object)
 * @returns `{npv, irr_percent, payback_periods, periods, total_inflow, total_outflow}` (object)
 */
export function evaluateCashFlows({ cashFlows, discountRatePercent, decimals }) {
  if (cashFlows.length < 2) throw invalidInput("`cash_flows` needs at least 2 numbers: the investment and one later period");
  if (cashFlows.length > MAX_CASH_FLOWS) throw invalidInput(`\`cash_flows\` can have at most ${MAX_CASH_FLOWS} numbers`);
  cashFlows.forEach((flow, index) => requireFinite(`cash_flows[${index}]`, flow));
  if (discountRatePercent <= -100) throw invalidInput("`discount_rate_percent` must be above -100");
  const rate = discountRatePercent / 100;
  const signs = cashFlows.filter((flow) => flow !== 0).map((flow) => Math.sign(flow));
  const signChanges = signs.filter((sign, index) => index > 0 && sign !== signs[index - 1]).length;
  const notes = [];
  let irr = null;
  if (signChanges === 1) irr = findIrr(cashFlows);
  else if (signChanges > 1) notes.push("IRR left out: the cash flows change between money in and money out more than once, so there is no single rate");
  else notes.push("IRR left out: it needs both money out and money in");
  // Payback: the first period where the running total reaches 0 from below, and only if it stays there.
  let cumulative = 0;
  let payback = null;
  let wasBelow = false;
  for (let period = 0; period < cashFlows.length; period += 1) {
    const before = cumulative;
    cumulative += cashFlows[period];
    if (before < 0) wasBelow = true;
    if (cumulative < 0) payback = null;
    else if (payback === null && before < 0 && cumulative >= 0) payback = roundMoney(period - 1 + -before / cashFlows[period], 2);
  }
  if (!wasBelow && cashFlows[0] >= 0) notes.push("Payback left out: there is no investment (the first cash flow is not negative)");
  else if (payback === null) notes.push("Payback left out: the money put in is not earned back within these periods");
  return assertFiniteResult({
    npv: roundMoney(presentValue(rate, cashFlows), decimals),
    discount_rate_percent: discountRatePercent,
    irr_percent: irr === null ? null : roundMoney(irr * 100, 2),
    payback_periods: payback,
    periods: cashFlows.length - 1,
    total_inflow: roundMoney(cashFlows.filter((flow) => flow > 0).reduce((sum, flow) => sum + flow, 0), decimals),
    total_outflow: roundMoney(cashFlows.filter((flow) => flow < 0).reduce((sum, flow) => sum + flow, 0), decimals),
    ...(notes.length ? { notes } : {}),
  });
}

/**
 * Cash runway: how many months the cash lasts at the current net burn.
 *
 * @param input - `{cash, monthlyExpenses, monthlyRevenue, decimals}` (object)
 * @returns `{net_burn_per_month, runway_months, status}` (object)
 */
export function computeRunway({ cash, monthlyExpenses, monthlyRevenue, decimals }) {
  if (cash < 0 || monthlyExpenses < 0 || monthlyRevenue < 0) throw invalidInput("`cash`, `monthly_expenses` and `monthly_revenue` cannot be negative");
  const netBurn = monthlyExpenses - monthlyRevenue;
  if (netBurn <= 0) {
    return { net_burn_per_month: roundMoney(netBurn, decimals), runway_months: null, status: "profitable", message: "Revenue covers expenses, so cash is not running down" };
  }
  const months = cash / netBurn;
  const status = months < 3 ? "critical" : months < 6 ? "watch" : "healthy";
  return assertFiniteResult({ net_burn_per_month: roundMoney(netBurn, decimals), runway_months: roundMoney(months, 1), status });
}

/**
 * Compound growth: future value of an amount, or the growth rate (CAGR) between two values.
 *
 * @param input - `{startValue, endValue?, ratePercent?, periods, decimals}`; give `endValue` or `ratePercent` (object)
 * @returns `{start_value, end_value, rate_percent, periods}` (object)
 */
export function computeGrowth({ startValue, endValue, ratePercent, periods, decimals }) {
  if (periods <= 0) throw invalidInput("`periods` must be more than 0");
  if ((endValue === undefined) === (ratePercent === undefined)) throw invalidInput("Give either `end_value` (to find the growth rate) or `rate_percent` (to find the end value)");
  if (ratePercent !== undefined) {
    if (ratePercent <= -100) throw invalidInput("`rate_percent` must be above -100");
    return assertFiniteResult({ start_value: startValue, end_value: roundMoney(startValue * (1 + ratePercent / 100) ** periods, decimals), rate_percent: ratePercent, periods });
  }
  if (startValue <= 0 || endValue <= 0) throw invalidInput("Growth rate needs `start_value` and `end_value` above 0");
  return assertFiniteResult({ start_value: startValue, end_value: endValue, rate_percent: roundMoney(((endValue / startValue) ** (1 / periods) - 1) * 100, 2), periods });
}
