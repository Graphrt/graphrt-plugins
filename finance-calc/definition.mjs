/**
 * finance-calc plugin definition: business money maths that runs offline, with no account, no network and no
 * secrets (`localOnly`, `noCredentials`). Every operation only calculates, so every tool is a `read`.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { financeOperations } from "./operations/finance-operations.mjs";

export const pluginDefinition = withToolEffects(
  {
    name: "finance-calc",
    // Declared for the plugin sandbox: pure computation, no network, no files, no other program.
    sandbox: { exec: false },
    version: "1.0.1",
    description: "Business money maths, offline: loan installments (annuity, flat, declining), price and margin, break-even, NPV/IRR/payback, cash runway and growth rate",
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: 30000, max_concurrency: 8 },
    createClient: () => ({}),
    operations: financeOperations,
  },
  { read: financeOperations.map((operation) => operation.name) },
);
