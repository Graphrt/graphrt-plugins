/**
 * id-formats plugin definition: Indonesian data formats that run offline (`localOnly`, `noCredentials`). Checks the
 * shape of phone numbers, NPWP and NIK; never looks anything up, so every tool is a `read`.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { formatOperations } from "./operations/format-operations.mjs";

export const pluginDefinition = withToolEffects(
  {
    name: "id-formats",
    // Declared for the plugin sandbox: pure computation, no network, no files, no other program.
    sandbox: { exec: false },
    version: "1.0.0",
    description: "Indonesian data formats, offline: amount in words (terbilang), Rupiah formatting, +62 phone cleanup, NPWP check and NIK structure",
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: 30000, max_concurrency: 8 },
    createClient: () => ({}),
    operations: formatOperations,
  },
  { read: formatOperations.map((operation) => operation.name) },
);
