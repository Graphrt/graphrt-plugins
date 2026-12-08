/**
 * pii-mask plugin definition: replaces personal data with tokens before a model sees it and restores it afterwards.
 * Local only: no network, no secrets, no model. The token map lives in this process's memory (lib/vault.mjs).
 * Every operation is a node only, so an agent cannot call `unmask` or turn the guard off.
 */
import { piiOperations } from "./operations/pii-operations.mjs";

export const pluginDefinition = {
  name: "pii-mask",
  version: "0.2.0",
  description: "Replace personal data (emails, phone numbers, NIK, NPWP, cards, bank accounts, person names, addresses and your own fields) with tokens before a model sees it, restore it afterwards, and stop a run when personal data is still in a model's input; all local, no model",
  minGraphrtVersion: "0.8.0",
  localOnly: true,
  extraEnv: ["PII_MASK_CONFIG_DIRS"],
  limits: { timeout_ms: 30000, max_concurrency: 4 },
  resolveAccessToken: () => "local",
  createClient: () => ({}),
  operations: piiOperations,
};
