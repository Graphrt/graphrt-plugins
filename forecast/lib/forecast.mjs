/** Time series forecasting for business numbers (sales, visits, orders). Pure functions, no I/O. */
import { assertFiniteResult, invalidInput } from "./errors.mjs";

export const MAX_POINTS = 5000;
export const MAX_HORIZON = 120;
const METHODS = ["moving_average", "linear_trend", "holt_linear", "seasonal_trend"];

const sum = (values) => values.reduce((total, value) => total + value, 0);
const mean = (values) => sum(values) / values.length;
const round = (value, decimals) => Number(value.toFixed(decimals));

function linearFit(values) {
  const count = values.length;
  const meanX = (count - 1) / 2;
  const meanY = mean(values);
  let covariance = 0;
  let variance = 0;
  values.forEach((value, index) => {
    covariance += (index - meanX) * (value - meanY);
    variance += (index - meanX) ** 2;
  });
  const slope = variance === 0 ? 0 : covariance / variance;
  return { slope, intercept: meanY - slope * meanX };
}

function movingAverageForecaster(window) {
  return (history, horizon) => {
    const level = mean(history.slice(-Math.min(window, history.length)));
    return Array.from({ length: horizon }, () => level);
  };
}

function linearTrendForecaster(history, horizon) {
  const { slope, intercept } = linearFit(history);
  return Array.from({ length: horizon }, (_, step) => intercept + slope * (history.length + step));
}

/** Holt's linear exponential smoothing with a small grid search for alpha and beta. */
function holtForecaster(history, horizon) {
  let best = null;
  for (const alpha of [0.2, 0.4, 0.6, 0.8]) {
    for (const beta of [0.1, 0.3, 0.5]) {
      let level = history[0];
      let trend = history.length > 1 ? history[1] - history[0] : 0;
      let error = 0;
      for (let index = 1; index < history.length; index += 1) {
        error += (history[index] - (level + trend)) ** 2;
        const previousLevel = level;
        level = alpha * history[index] + (1 - alpha) * (level + trend);
        trend = beta * (level - previousLevel) + (1 - beta) * trend;
      }
      if (best === null || error < best.error) best = { error, level, trend };
    }
  }
  return Array.from({ length: horizon }, (_, step) => best.level + best.trend * (step + 1));
}

/**
 * Linear trend plus a repeating seasonal offset per position in the season (monthly data: season 12). Trend and season
 * are fitted in turns (backfitting) so the seasonal pattern does not tilt the trend line.
 */
function seasonalTrendForecaster(seasonLength) {
  return (history, horizon) => {
    let seasonal = Array.from({ length: seasonLength }, () => 0);
    let fit = { slope: 0, intercept: 0 };
    for (let round = 0; round < 25; round += 1) {
      fit = linearFit(history.map((value, index) => value - seasonal[index % seasonLength]));
      const groups = Array.from({ length: seasonLength }, () => []);
      history.forEach((value, index) => groups[index % seasonLength].push(value - (fit.intercept + fit.slope * index)));
      const raw = groups.map((group) => (group.length ? mean(group) : 0));
      const centre = mean(raw);
      seasonal = raw.map((value) => value - centre);
    }
    return Array.from({ length: horizon }, (_, step) => {
      const index = history.length + step;
      return fit.intercept + fit.slope * index + seasonal[index % seasonLength];
    });
  };
}

function forecasterFor(method, seasonLength) {
  if (method === "moving_average") return movingAverageForecaster(3);
  if (method === "linear_trend") return linearTrendForecaster;
  if (method === "holt_linear") return holtForecaster;
  return seasonalTrendForecaster(seasonLength);
}

/** Rolling-origin backtest over the last points: returns MAE and sMAPE, or null when there is too little history. */
function backtest(values, forecaster, minimumTrain) {
  const tests = Math.min(6, values.length - minimumTrain);
  if (tests < 2) return null;
  const errors = [];
  const percentErrors = [];
  for (let origin = values.length - tests; origin < values.length; origin += 1) {
    const predicted = forecaster(values.slice(0, origin), 1)[0];
    const actual = values[origin];
    errors.push(Math.abs(actual - predicted));
    const scale = Math.abs(actual) + Math.abs(predicted);
    percentErrors.push(scale === 0 ? 0 : (2 * Math.abs(actual - predicted)) / scale);
  }
  return { mae: mean(errors), smape: mean(percentErrors) * 100, errors };
}

/**
 * Forecasts the next `horizon` periods.
 *
 * @param input - `{values (oldest first), horizon, method ("auto" or one of METHODS), seasonLength?, decimals, nonNegative}` (object)
 * @returns `{method, forecast: [{period, value, low, high}], backtest, history_points, warnings}` (object)
 */
export function forecastSeries({ values, horizon, method, seasonLength, decimals, nonNegative }) {
  if (values.length < 3) throw invalidInput("`values` needs at least 3 numbers (oldest first); with fewer there is nothing to base a forecast on");
  if (values.length > MAX_POINTS) throw invalidInput(`\`values\` can have at most ${MAX_POINTS} numbers`);
  values.forEach((value, index) => {
    if (!Number.isFinite(value)) throw invalidInput(`\`values[${index}]\` is not a number`);
  });
  if (horizon < 1 || horizon > MAX_HORIZON) throw invalidInput(`\`periods_ahead\` must be between 1 and ${MAX_HORIZON}`);
  const warnings = [];
  if (values.some((value) => Math.abs(value) > 1e15)) throw invalidInput("`values` are too large to forecast; use smaller units (for example millions)");
  const seasonAvailable = seasonLength !== undefined && seasonLength >= 2 && values.length >= 2 * seasonLength;
  if (seasonLength !== undefined && !seasonAvailable) warnings.push(`Seasonality ignored: it needs at least two full seasons (${2 * seasonLength} points), you gave ${values.length}`);
  if (seasonLength !== undefined && method !== "auto" && method !== "seasonal_trend") warnings.push(`season_length was not used because method is ${method}; use method auto or seasonal_trend to include the seasonal pattern`);
  if (values.length < 6) warnings.push("Very little history (under 6 points): treat the forecast as a rough guide");
  if (method === "seasonal_trend" && !seasonAvailable) throw invalidInput("`seasonal_trend` needs `season_length` (2 or more, e.g. 12 for monthly data) and at least two full seasons of values");
  const candidates = method === "auto" ? METHODS.filter((name) => name !== "seasonal_trend" || seasonAvailable) : [method];
  const scored = candidates.map((name) => {
    const forecaster = forecasterFor(name, seasonLength);
    return { name, forecaster, result: backtest(values, forecaster, seasonAvailable ? seasonLength + 2 : 3) };
  });
  const comparable = scored.filter((entry) => entry.result !== null);
  const chosen = comparable.length > 0 ? comparable.reduce((best, entry) => (entry.result.mae < best.result.mae ? entry : best)) : scored[0];
  const predictions = chosen.forecaster(values, horizon);
  const spread = chosen.result ? Math.sqrt(mean(chosen.result.errors.map((error) => error ** 2))) : null;
  if (chosen.result === null) warnings.push("Too little history to test the forecast on past data, so no accuracy or range is given");
  const clamp = (value) => (nonNegative ? Math.max(0, value) : value);
  if (nonNegative && predictions.some((prediction) => prediction < 0)) warnings.push("Some predictions were below zero and are shown as 0 (non_negative is on); if your numbers can be negative, set non_negative to false");
  if (spread === 0) warnings.push("The method matched the past exactly, so the range has no width; real results can still differ");
  return assertFiniteResult({
    method: chosen.name,
    forecast: predictions.map((prediction, step) => ({
      period: step + 1,
      value: round(clamp(prediction), decimals),
      ...(spread === null ? {} : { low: round(clamp(prediction - 1.96 * spread * Math.sqrt(step + 1)), decimals), high: round(clamp(prediction + 1.96 * spread * Math.sqrt(step + 1)), decimals) }),
    })),
    backtest: chosen.result ? { mean_absolute_error: round(chosen.result.mae, decimals + 2), smape_percent: round(chosen.result.smape, 1), points_tested: chosen.result.errors.length } : null,
    methods_compared: comparable.length > 1 ? comparable.map((entry) => ({ method: entry.name, mean_absolute_error: round(entry.result.mae, decimals + 2) })) : undefined,
    history_points: values.length,
    warnings,
  });
}
