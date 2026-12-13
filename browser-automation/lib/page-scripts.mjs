/**
 * Fixed in-page scripts. Playwright and the CDP evaluator serialise their source text, so every function here is
 * SELF-CONTAINED (no imports, no outer variables) and takes one JSON-serialisable argument.
 *
 * The plugin never runs script text that came from an agent or a workflow: these functions are the whole set.
 * `snapshotInPage`, `detectChallengeInPage` and `detectPasswordFormInPage` run in an isolated world (see page-reader.mjs),
 * so the page's own replacements of built-ins cannot change them. Nothing here writes to the DOM.
 */

/** Source of the pattern that marks a field as sensitive (see isSensitiveInPage). Passed to the scripts as text. */
export const SENSITIVE_PATTERN_SOURCE =
  "pass|pwd|otp|token|secret|(^|[^a-z])pin([^a-z]|$)|cvv|cvc|card|nik|ktp|npwp|verifikasi|verification|one-time|2fa|mfa|ssn";
export const MASKED_VALUE = "[disembunyikan]";

export const LIMITS = Object.freeze({ maxElements: 150, maxNameChars: 100, maxValueChars: 100, maxHrefChars: 120, maxFieldChars: 2000, maxFieldValues: 50 });

/**
 * Lists the visible, interactive elements and headings of the main frame, or (with `verify`) checks one element.
 *
 * @param argument - `{limits, sensitivePattern, verify?: {path, fingerprint}}` (object)
 * @returns `{title, url, total, truncated, elements: [{n, tag, role, name, path, fingerprint, ...}]}`, or `{found, matches}` in verify mode (object)
 */
export function snapshotInPage(argument) {
  const { limits, sensitivePattern } = argument;
  const sensitiveRegex = new RegExp(sensitivePattern, "i");
  const clean = (text, maxChars) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, maxChars);
  const INTERACTIVE = [
    "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary", "h1", "h2", "h3", "h4", "h5", "h6",
    "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]", "[role=menuitem]", "[role=switch]", "[role=textbox]",
    "[role=combobox]", "[role=option]", "[role=searchbox]", "[role=slider]", "[contenteditable=''], [contenteditable=true]",
  ].join(", ");
  const INPUT_ROLES = { checkbox: "checkbox", radio: "radio", button: "button", submit: "button", reset: "button", image: "button", range: "slider", number: "spinbutton", search: "searchbox" };
  const roleOf = (element) => {
    const explicit = (element.getAttribute("role") ?? "").trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = element.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return element.multiple || element.size > 1 ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") return INPUT_ROLES[(element.getAttribute("type") ?? "text").toLowerCase()] ?? "textbox";
    return "generic";
  };
  const isVisible = (element) => {
    if (typeof element.checkVisibility === "function") return element.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
    return element.getClientRects().length > 0;
  };
  const nameOf = (element) => {
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      if (clean(text, 1000)) return clean(text, limits.maxNameChars);
    }
    const ariaLabel = clean(element.getAttribute("aria-label"), limits.maxNameChars);
    if (ariaLabel) return ariaLabel;
    const tag = element.tagName.toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea") {
      const type = (element.getAttribute("type") ?? "").toLowerCase();
      if (tag === "input" && ["button", "submit", "reset"].includes(type) && element.value) return clean(element.value, limits.maxNameChars);
      const labelText = clean([...(element.labels ?? [])].map((label) => label.textContent).join(" "), limits.maxNameChars);
      if (labelText) return labelText;
      return clean(element.getAttribute("placeholder") ?? element.getAttribute("title") ?? element.getAttribute("name"), limits.maxNameChars);
    }
    const text = clean(element.textContent, limits.maxNameChars);
    if (text) return text;
    return clean(element.getAttribute("alt") ?? element.querySelector("img[alt]")?.getAttribute("alt") ?? element.getAttribute("title"), limits.maxNameChars);
  };
  const isSensitive = (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag !== "input" && tag !== "textarea" && tag !== "select") return false;
    if ((element.getAttribute("type") ?? "").toLowerCase() === "password") return true;
    if (/one-time-code|current-password|new-password|(^|\s)cc-/i.test(element.getAttribute("autocomplete") ?? "")) return true;
    const labelText = [...(element.labels ?? [])].map((label) => label.textContent).join(" ");
    return sensitiveRegex.test([element.getAttribute("name"), element.id, element.getAttribute("aria-label"), element.getAttribute("placeholder"), labelText].join(" "));
  };
  const pathOf = (element) => {
    const segments = [];
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const tag = node.tagName.toLowerCase();
      const siblings = node.parentElement ? [...node.parentElement.children].filter((sibling) => sibling.tagName === node.tagName) : [node];
      segments.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
    }
    return segments.join(" > ");
  };
  const fingerprintOf = (parts) => {
    let hash = 0x811c9dc5;
    for (const character of parts.join("|")) {
      hash ^= character.codePointAt(0);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0").slice(0, 6);
  };
  const describe = (element, number) => {
    const tag = element.tagName.toLowerCase();
    const role = roleOf(element);
    const name = nameOf(element);
    const path = pathOf(element);
    const testId = element.getAttribute("data-testid") ?? element.getAttribute("data-test") ?? element.getAttribute("data-qa") ?? element.getAttribute("data-cy") ?? "";
    const entry = { n: number, tag, role, name, path, fingerprint: fingerprintOf([tag, role, name, testId, path]) };
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const type = (element.getAttribute("type") ?? "text").toLowerCase();
      const sensitive = isSensitive(element);
      entry.input_type = tag === "input" ? type : tag;
      if (type === "checkbox" || type === "radio") entry.checked = Boolean(element.checked);
      else if (tag === "select") entry.value = sensitive ? "[disembunyikan]" : clean([...element.selectedOptions].map((option) => option.label).join(", "), limits.maxValueChars);
      else if (!["button", "submit", "reset", "image"].includes(type)) entry.value = sensitive ? "[disembunyikan]" : clean(element.value, limits.maxValueChars);
      entry.sensitive = sensitive;
      entry.disabled = Boolean(element.disabled);
      entry.required = Boolean(element.required);
    } else {
      if (element.hasAttribute("aria-checked")) entry.checked = element.getAttribute("aria-checked") === "true";
      if (element.getAttribute("aria-disabled") === "true" || element.disabled) entry.disabled = true;
    }
    if (role === "heading") entry.level = /^h([1-6])$/.test(tag) ? Number(tag[1]) : Number(element.getAttribute("aria-level") ?? 0) || null;
    if (tag === "a") {
      try {
        const link = new URL(element.href);
        entry.href = clean(`${link.origin}${link.pathname}`, limits.maxHrefChars);
      } catch {
        // Not a parsable link: leave the href out.
      }
    }
    return entry;
  };
  if (argument.verify) {
    let target = null;
    try {
      target = document.querySelectorAll(argument.verify.path).length === 1 ? document.querySelector(argument.verify.path) : null;
    } catch {
      target = null;
    }
    return { found: target !== null, matches: target !== null && describe(target, 0).fingerprint === argument.verify.fingerprint };
  }
  const candidates = [...document.querySelectorAll(INTERACTIVE)].filter(isVisible);
  const elements = candidates.slice(0, limits.maxElements).map((element, index) => describe(element, index + 1));
  return { title: clean(document.title, 200), url: location.href, total: candidates.length, truncated: candidates.length > elements.length, elements };
}

/**
 * Looks for a CAPTCHA or bot-challenge page in the main frame and its iframes. It only detects; nothing is solved.
 *
 * @returns `{detected, reason}` where reason names what matched, never page text (object)
 */
export function detectChallengeInPage() {
  const frameHint = /recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com|arkoselabs|funcaptcha/i;
  for (const frame of document.querySelectorAll("iframe")) {
    if (frameHint.test(`${frame.getAttribute("src") ?? ""} ${frame.getAttribute("name") ?? ""} ${frame.getAttribute("title") ?? ""}`)) {
      return { detected: true, reason: "a CAPTCHA frame is on the page" };
    }
  }
  if (document.querySelector(".g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], #challenge-form, #cf-challenge-running")) {
    return { detected: true, reason: "a CAPTCHA widget is on the page" };
  }
  const heading = `${document.title} ${document.querySelector("h1")?.textContent ?? ""}`;
  if (/verify (that )?you are (a )?human|are you a (robot|human)|just a moment\.\.\.|checking your browser|attention required/i.test(heading)) {
    return { detected: true, reason: "the page is a bot-verification page" };
  }
  return { detected: false, reason: null };
}

/**
 * Tells whether the main frame shows a password field a person could type into: the sign that a saved login no longer
 * works. It reads no value; only whether such a field is visible.
 *
 * @returns `{visible}` (object)
 */
export function detectPasswordFormInPage() {
  for (const field of document.querySelectorAll("input[type=password]")) {
    const box = field.getBoundingClientRect();
    const style = getComputedStyle(field);
    if (box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none" && !field.disabled) return { visible: true };
  }
  return { visible: false };
}

/**
 * Reads one field from the elements a locator matched (`locator.evaluateAll`). Runs in the page's own world, which
 * is fine: the values are untrusted page content either way.
 *
 * @param elements - Matched elements (Element[])
 * @param argument - `{attribute, all, limits, sensitivePattern}` (object)
 * @returns `{matchCount, values}`; values of sensitive fields are masked (object)
 */
export function readFieldInPage(elements, argument) {
  const { attribute, all, limits, sensitivePattern } = argument;
  const sensitiveRegex = new RegExp(sensitivePattern, "i");
  const isSensitive = (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag !== "input" && tag !== "textarea" && tag !== "select") return false;
    if ((element.getAttribute("type") ?? "").toLowerCase() === "password") return true;
    if (/one-time-code|current-password|new-password|(^|\s)cc-/i.test(element.getAttribute("autocomplete") ?? "")) return true;
    const labelText = [...(element.labels ?? [])].map((label) => label.textContent).join(" ");
    return sensitiveRegex.test([element.getAttribute("name"), element.id, element.getAttribute("aria-label"), element.getAttribute("placeholder"), labelText].join(" "));
  };
  const chosen = (all ? elements : elements.slice(0, 1)).slice(0, limits.maxFieldValues);
  const values = chosen.map((element) => {
    if (isSensitive(element) && (attribute === null || attribute === "value")) return "[disembunyikan]";
    const raw = attribute === null ? (element.value !== undefined && element.tagName !== "BUTTON" && element.tagName !== "LI" ? element.value : element.textContent) : element.getAttribute(attribute);
    return raw === null || raw === undefined ? null : String(raw).replace(/\s+/g, " ").trim().slice(0, limits.maxFieldChars);
  });
  return { matchCount: elements.length, values };
}
