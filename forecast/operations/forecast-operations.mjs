/** forecast operations: map node/tool arguments onto lib/forecast.mjs. */
import { forecastSeries } from "../lib/forecast.mjs";

const forecast = {
  name: "forecast_series",
  title: "Forecast the next periods",
  description: "Predict the next months (or weeks, days) of sales, orders or visits from past numbers: picks the best of four simple methods by testing them on your own history, and gives a likely range and how accurate it was",
  parameters: {
    type: "object",
    properties: {
      values: { type: "array", items: { type: "number" }, maxItems: 5000, description: "Past numbers, oldest first, one per period, e.g. monthly sales [120, 135, 128, 150, 162, 158]" },
      periods_ahead: { type: "integer", minimum: 1, maximum: 120, default: 3, description: "How many periods to predict" },
      method: { type: "string", enum: ["auto", "moving_average", "linear_trend", "holt_linear", "seasonal_trend"], default: "auto", description: "auto tries every method on your history and keeps the most accurate" },
      season_length: { type: "integer", minimum: 2, maximum: 366, description: "Periods in one cycle: 12 for monthly data with a yearly pattern, 7 for daily data with a weekly pattern. Needs two full cycles of history" },
      non_negative: { type: "boolean", default: true, description: "Never predict below zero (right for sales and counts)" },
      decimals: { type: "integer", minimum: 0, maximum: 6, default: 0, description: "Decimal places in the results" },
    },
    required: ["values"],
  },
  run: async ({ args }) => ({
    data: forecastSeries({ values: args.values, horizon: args.periods_ahead, method: args.method, seasonLength: args.season_length, decimals: args.decimals, nonNegative: args.non_negative }),
  }),
};

export const forecastOperations = [forecast];
