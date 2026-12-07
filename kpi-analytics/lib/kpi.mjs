/** KPI maths for business reports. Pure functions, no I/O. */
import { assertFiniteResult, invalidInput } from "./errors.mjs";

export const MAX_ITEMS = 20000;
const round = (value, decimals) => (value === null ? null : Number(value.toFixed(decimals)));
const sum = (values) => values.reduce((total, value) => total + value, 0);

function checkNumbers(name, values, minimum = 1) {
  if (values.length < minimum) throw invalidInput(`\`${name}\` needs at least ${minimum} number${minimum === 1 ? "" : "s"}`);
  if (values.length > MAX_ITEMS) throw invalidInput(`\`${name}\` can have at most ${MAX_ITEMS} numbers`);
  values.forEach((value, index) => {
    if (!Number.isFinite(value)) throw invalidInput(`\`${name}[${index}]\` is not a number`);
  });
}

/** Percentage change, null when the base is 0. */
function percentChange(previous, current) {
  return previous === 0 ? null : ((current - previous) / Math.abs(previous)) * 100;
}

/**
 * This period against another (last month, same month last year).
 *
 * @param input - `{current, previous, higherIsBetter, decimals}` (object)
 * @returns `{current, previous, change, change_percent, direction, verdict}` (object)
 */
export function comparePeriods({ current, previous, higherIsBetter, decimals }) {
  const change = current - previous;
  assertFiniteResult(change);
  const percent = percentChange(previous, current);
  const direction = change > 0 ? "up" : change < 0 ? "down" : "flat";
  const verdict = direction === "flat" ? "unchanged" : (direction === "up") === higherIsBetter ? "better" : "worse";
  return { current, previous, change: round(change, decimals), change_percent: round(percent, 1), direction, verdict, ...(percent === null ? { note: "No percentage: the earlier value is 0" } : {}) };
}

/**
 * Actual against target with a traffic light.
 *
 * @param input - `{actual, target, higherIsBetter, greenAtPercent, amberAtPercent, elapsedPercent?, decimals}` (object)
 * @returns `{attainment_percent, status, gap, pace?}` (object)
 */
export function targetStatus({ actual, target, higherIsBetter, greenAtPercent, amberAtPercent, elapsedPercent, decimals }) {
  if (target === 0) throw invalidInput("`target` cannot be 0: there is nothing to measure against");
  if (target < 0 || actual < 0) throw invalidInput("`actual` and `target` must be 0 or more; for a loss or a negative balance compare the difference with `compare_periods`");
  if (amberAtPercent > greenAtPercent) throw invalidInput("`amber_at_percent` cannot be above `green_at_percent`");
  const attainment = higherIsBetter ? (actual / target) * 100 : (target / actual) * 100;
  const score = actual === 0 && !higherIsBetter ? Infinity : attainment;
  const status = score >= greenAtPercent ? "green" : score >= amberAtPercent ? "amber" : "red";
  const result = { actual, target, attainment_percent: Number.isFinite(score) ? round(score, 1) : null, status, gap: round(higherIsBetter ? target - actual : actual - target, decimals) };
  if (elapsedPercent !== undefined) {
    if (elapsedPercent <= 0 || elapsedPercent > 100) throw invalidInput("`elapsed_percent` must be above 0 and at most 100");
    const expected = (target * elapsedPercent) / 100;
    result.pace = { expected_by_now: round(expected, decimals), ahead_of_pace: round(higherIsBetter ? actual - expected : expected - actual, decimals), projected_at_period_end: round((actual * 100) / elapsedPercent, decimals) };
  }
  return result;
}

/**
 * Descriptive statistics of a list of numbers.
 *
 * @param input - `{values, decimals}` (object)
 * @returns `{count, sum, mean, median, min, max, stdev, first_to_last_change_percent}` (object)
 */
export function summarizeSeries({ values, decimals }) {
  checkNumbers("values", values);
  const sorted = [...values].sort((left, right) => left - right);
  const mean = sum(values) / values.length;
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  const variance = values.length > 1 ? sum(values.map((value) => (value - mean) ** 2)) / (values.length - 1) : 0;
  return assertFiniteResult({
    count: values.length,
    sum: round(sum(values), decimals),
    mean: round(mean, decimals),
    median: round(median, decimals),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    stdev: round(Math.sqrt(variance), decimals),
    first_to_last_change_percent: values.length > 1 ? round(percentChange(values[0], values[values.length - 1]), 1) : null,
    period_changes_percent: values.slice(1).map((value, index) => round(percentChange(values[index], value), 1)),
    ...(values.slice(0, -1).includes(0) ? { note: "A change shows null where the earlier period was 0, because a percentage of 0 is undefined" } : {}),
  });
}

function quantile(sorted, fraction) {
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/**
 * Finds numbers that stand out from the rest.
 *
 * @param input - `{values, method ("iqr" or "zscore"), threshold}` (object)
 * @returns `{method, bounds, anomalies: [{index, value, direction}]}` (object)
 */
export function findAnomalies({ values, method, threshold }) {
  checkNumbers("values", values, 4);
  const anomalies = [];
  let bounds = null;
  if (method === "iqr") {
    const sorted = [...values].sort((left, right) => left - right);
    const [first, third] = [quantile(sorted, 0.25), quantile(sorted, 0.75)];
    const low = first - threshold * (third - first);
    const high = third + threshold * (third - first);
    bounds = { low: round(low, 4), high: round(high, 4) };
    values.forEach((value, index) => {
      if (value < low) anomalies.push({ index, value, direction: "low" });
      else if (value > high) anomalies.push({ index, value, direction: "high" });
    });
  } else {
    // Each number is compared with the average and spread of all the OTHERS, so one big outlier cannot hide itself.
    values.forEach((value, index) => {
      const others = values.filter((_, otherIndex) => otherIndex !== index);
      const mean = sum(others) / others.length;
      const deviation = Math.sqrt(sum(others.map((other) => (other - mean) ** 2)) / (others.length - 1));
      const distance = Math.abs(value - mean);
      if (deviation === 0 ? distance > 0 : distance / deviation > threshold) anomalies.push({ index, value, direction: value > mean ? "high" : "low" });
    });
  }
  return assertFiniteResult({ method, threshold, ...(bounds ? { bounds } : {}), count: anomalies.length, anomalies });
}

/**
 * ABC (Pareto) analysis: which few items make most of the value.
 *
 * @param input - `{items: [{name, value}], aPercent, bPercent, decimals}` (object)
 * @returns `{total, classes: {A, B, C}, items: [{name, value, share_percent, cumulative_percent, class}]}` (object)
 */
export function abcAnalysis({ items, aPercent, bPercent, decimals }) {
  if (items.length === 0) throw invalidInput("`items` needs at least one item");
  if (items.length > MAX_ITEMS) throw invalidInput(`\`items\` can have at most ${MAX_ITEMS} items`);
  if (aPercent >= bPercent) throw invalidInput("`a_percent` must be below `b_percent`");
  const cleaned = items.map((item, index) => {
    const value = typeof item?.value === "string" && item.value.trim() !== "" ? Number(item.value) : item?.value;
    if (typeof item !== "object" || item === null || !Number.isFinite(value) || value < 0) throw invalidInput(`\`items[${index}]\` needs a \`name\` and a \`value\` of 0 or more`);
    return { name: String(item.name ?? `item ${index + 1}`), value };
  });
  const total = sum(cleaned.map((item) => item.value));
  if (total === 0) throw invalidInput("All values are 0, so there is nothing to rank");
  cleaned.sort((left, right) => right.value - left.value);
  const classes = { A: 0, B: 0, C: 0 };
  let cumulative = 0;
  const ranked = cleaned.map((item) => {
    const before = cumulative;
    cumulative += item.value;
    const itemClass = before < aPercent * total / 100 ? "A" : before < bPercent * total / 100 ? "B" : "C";
    classes[itemClass] += 1;
    return { ...item, share_percent: round((item.value / total) * 100, 1), cumulative_percent: round((cumulative / total) * 100, 1), class: itemClass };
  });
  return { total: round(total, decimals), classes, items: ranked };
}
