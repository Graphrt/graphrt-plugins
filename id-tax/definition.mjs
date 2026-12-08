/**
 * id-tax plugin definition: Indonesian tax calculators that run offline (`localOnly`, `noCredentials`). They only
 * calculate: no filing, no e-Faktur, no network, so every tool is a `read`.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { taxOperations } from "./operations/tax-operations.mjs";

export const pluginDefinition = withToolEffects(
  {
    name: "id-tax",
    // Declared for the plugin sandbox: pure computation, no network, no files, no other program.
    sandbox: { exec: false },
    version: "1.0.0",
    description: "Indonesian tax calculators, offline: PPN, PPh 23 and other withholding, monthly final tax for small businesses, and invoice totals with PPN",
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: 30000, max_concurrency: 8 },
    createClient: () => ({}),
    operations: taxOperations,
  },
  { read: taxOperations.map((operation) => operation.name) },
);
