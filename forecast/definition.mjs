/**
 * forecast plugin definition: short-term forecasting of business numbers, offline (`localOnly`, `noCredentials`).
 * It only calculates from the numbers it is given, so its tool is a `read`.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { forecastOperations } from "./operations/forecast-operations.mjs";

export const pluginDefinition = withToolEffects(
  {
    name: "forecast",
    // Declared for the plugin sandbox: pure computation, no network, no files, no other program.
    sandbox: { exec: false },
    version: "1.0.0",
    description: "Sales and demand forecast from past numbers, offline: tests simple methods (moving average, trend, Holt, seasonal) on your own history and returns the best with a likely range and accuracy",
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: 30000, max_concurrency: 4 },
    createClient: () => ({}),
    operations: forecastOperations,
  },
  { read: forecastOperations.map((operation) => operation.name) },
);
