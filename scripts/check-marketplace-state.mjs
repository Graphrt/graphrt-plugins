/**
 * Checks the shape of marketplace-state.json (yanks, deprecations, channel pins; see scripts/lib/marketplace-state.mjs).
 * Whether the named versions are published is checked when the release workflow applies it to the head.
 *
 * Usage: node scripts/check-marketplace-state.mjs
 */
import { readMarketplaceState } from "./lib/marketplace-state.mjs";

try {
  const state = readMarketplaceState();
  const count = Object.keys(state.plugins).length + Object.keys(state.skills).length;
  console.error(`marketplace-state.json: ${count} entr${count === 1 ? "y" : "ies"}`);
} catch (error) {
  console.error(`check-marketplace-state: ${error.message}`);
  process.exit(1);
}
