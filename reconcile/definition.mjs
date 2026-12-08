/**
 * reconcile plugin definition: matches bank rows with invoice or ledger rows, offline (`localOnly`,
 * `noCredentials`). It only compares the rows it is given and changes nothing anywhere, so every tool is a `read`.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { reconcileOperations } from "./operations/reconcile-operations.mjs";

export const pluginDefinition = withToolEffects(
  {
    name: "reconcile",
    // Declared for the plugin sandbox: pure computation, no network, no files, no other program.
    sandbox: { exec: false },
    version: "1.0.0",
    description: "Bank reconciliation, offline: match bank statement rows to invoices or ledger rows by amount, date and reference, list what is unmatched, and find double-entered transactions",
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: 60000, max_concurrency: 4 },
    createClient: () => ({}),
    operations: reconcileOperations,
  },
  { read: reconcileOperations.map((operation) => operation.name) },
);
