/**
 * kpi-analytics plugin definition: KPI maths for business reports, offline (`localOnly`, `noCredentials`). It only
 * calculates from the numbers it is given, so every tool is a `read`.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { kpiOperations } from "./operations/kpi-operations.mjs";

export const pluginDefinition = withToolEffects(
  {
    name: "kpi-analytics",
    // Declared for the plugin sandbox: pure computation, no network, no files, no other program.
    sandbox: { exec: false },
    version: "1.0.0",
    description: "KPI maths for reports, offline: this period vs last, target status with traffic light and pace, series summary, unusual numbers, and ABC (Pareto) ranking",
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: 30000, max_concurrency: 8 },
    createClient: () => ({}),
    operations: kpiOperations,
  },
  { read: kpiOperations.map((operation) => operation.name) },
);
