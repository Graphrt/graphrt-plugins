/**
 * Small validated readers for environment variables.
 */
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { invalidInput } from "./errors.mjs";

/**
 * Reads a trimmed text variable.
 *
 * @param environment - Environment variables (object)
 * @param variableName - Variable to read (string)
 * @returns The trimmed value, or null when unset or blank (string | null)
 * @throws PluginError kind `invalid_input` - When the value contains a line break or NUL
 */
export function readText(environment, variableName) {
  const rawValue = environment?.[variableName];
  const trimmed = typeof rawValue === "string" ? rawValue.trim() : "";
  if (/[\r\n\0]/.test(trimmed)) throw invalidInput(`${variableName} must not contain line breaks`);
  return trimmed || null;
}

/**
 * Reads an integer variable within bounds.
 *
 * @param environment - Environment variables (object)
 * @param variableName - Variable to read (string)
 * @param defaultValue - Value when unset (number)
 * @param bounds - `{minimum, maximum}` (object)
 * @returns The integer (number)
 * @throws PluginError kind `invalid_input` - When the value is not an integer within bounds
 */
export function readInteger(environment, variableName, defaultValue, { minimum, maximum }) {
  const rawValue = readText(environment, variableName);
  if (rawValue === null) return defaultValue;
  const numericValue = Number(rawValue);
  if (!Number.isInteger(numericValue) || numericValue < minimum || numericValue > maximum) {
    throw invalidInput(`${variableName} must be an integer from ${minimum} to ${maximum}, got ${JSON.stringify(rawValue)}`);
  }
  return numericValue;
}

/**
 * Reads a comma-separated list of absolute (or `~/...`) directories.
 *
 * @param environment - Environment variables (object)
 * @param variableName - Variable to read (string)
 * @returns Absolute, normalised directories (string[])
 * @throws PluginError kind `invalid_input` - When an entry is relative
 */
export function readDirectoryList(environment, variableName) {
  const homeDirectory = environment?.HOME || homedir();
  return (readText(environment, variableName) ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      if (entry === "~") return homeDirectory;
      if (entry.startsWith("~/")) return join(homeDirectory, entry.slice(2));
      if (!isAbsolute(entry)) throw invalidInput(`${variableName}: ${JSON.stringify(entry)} must be absolute or start with ~/`);
      return resolve(entry);
    });
}
