/**
 * The recorder's in-page script: it watches what a PERSON does in the recording window and reports each action, with
 * the facts needed to choose a stable selector, to the plugin through a CDP binding.
 *
 * It runs in an ISOLATED WORLD (CDP `Page.addScriptToEvaluateOnNewDocument` with a `worldName`), and the binding is
 * registered for that world only (`Runtime.addBinding` with `executionContextName`). The page's own scripts therefore
 * cannot read the binding, replace built-ins the recorder uses, or call it with invented events. Only events with
 * `event.isTrusted === true` are used, so a page that dispatches or `.click()`s on its own is never recorded.
 *
 * The function is SELF-CONTAINED (it is serialised into the page: no imports, no outer variables) and takes one
 * JSON argument. It never writes to the page's DOM and never reads a sensitive field's value: for password,
 * one-time-code, card and similar fields, and for anything inside a form that has a password field, it reports that
 * something happened, not what was typed.
 *
 * Messages are JSON strings: `{v, nonce, seq, kind, ...}` where `kind` is `click`, `type`, `press`, `select`,
 * `login_form`, `frame_activity` or `unsupported`.
 */

export const RECORDER_WORLD_NAME = "graphrt-browser-automation-recorder";

/**
 * Installs the recorder listeners in the current document (main frame only; other frames only say they were used).
 *
 * @param argument - `{binding, flushName, nonce, sensitivePattern, limits}` (object)
 * @returns Nothing
 */
export function recorderInPage(argument) {
  const { binding, flushName, nonce, sensitivePattern, limits } = argument;
  const send = window[binding];
  if (typeof send !== "function") return;
  const isTopFrame = window === window.top;
  const sensitiveRegex = new RegExp(sensitivePattern, "i");
  const documentId = Math.random().toString(36).slice(2, 12);
  let sequence = 0;
  let frameReported = false;
  let loginReported = false;

  const post = (message) => {
    sequence += 1;
    try {
      send(JSON.stringify({ v: 1, nonce, seq: sequence, doc: documentId, ...message }));
    } catch {
      // The binding is gone (the page is being torn down): nothing to report to.
    }
  };

  if (!isTopFrame) {
    const reportFrame = (event) => {
      if (!event.isTrusted || frameReported) return;
      frameReported = true;
      post({ kind: "frame_activity" });
    };
    window.addEventListener("pointerdown", reportFrame, true);
    window.addEventListener("keydown", reportFrame, true);
    return;
  }

  const clean = (text, maxChars) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, maxChars);
  const quote = (value) => `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const isSafeAttributeValue = (value) => typeof value === "string" && value.length > 0 && value.length <= limits.maxAttributeChars && !/[\u0000-\u001f\u007f]/.test(value);
  const SCAN = [
    "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary", "h1", "h2", "h3", "h4", "h5", "h6",
    "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]", "[role=menuitem]", "[role=switch]", "[role=textbox]",
    "[role=combobox]", "[role=option]", "[role=searchbox]", "[role=slider]", "[contenteditable=''], [contenteditable=true]",
  ].join(", ");
  const INTERACTIVE = `${SCAN}, [role=treeitem], [role=menuitemcheckbox], [role=menuitemradio], [onclick], [tabindex]`;
  const INPUT_ROLES = { checkbox: "checkbox", radio: "radio", button: "button", submit: "button", reset: "button", image: "button", range: "slider", number: "spinbutton", search: "searchbox" };
  const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time", ""]);
  const TEST_ID_ATTRIBUTES = ["data-testid", "data-test", "data-qa", "data-cy"];
  const containerRoleOf = (element) => {
    const explicit = (element.getAttribute("role") ?? "").trim().split(/\s+/)[0];
    if (explicit === "row" || explicit === "listitem" || explicit === "article") return explicit;
    const tag = element.tagName.toLowerCase();
    if (tag === "tr") return "row";
    if (tag === "li") return "listitem";
    if (tag === "article") return "article";
    return null;
  };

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
  const isFormControl = (element) => ["input", "select", "textarea"].includes(element.tagName.toLowerCase());
  const isTextEntry = (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag === "textarea") return true;
    if (tag === "input") return TEXT_INPUT_TYPES.has((element.getAttribute("type") ?? "text").toLowerCase());
    return element.isContentEditable === true && tag !== "html" && tag !== "body";
  };
  const isCheckable = (element) => element.tagName.toLowerCase() === "input" && ["checkbox", "radio"].includes((element.getAttribute("type") ?? "").toLowerCase());
  const isFileInput = (element) => element.tagName.toLowerCase() === "input" && (element.getAttribute("type") ?? "").toLowerCase() === "file";
  const isSensitive = (element) => {
    if (!isFormControl(element)) return false;
    if ((element.getAttribute("type") ?? "").toLowerCase() === "password") return true;
    if (/one-time-code|current-password|new-password|(^|\s)cc-/i.test(element.getAttribute("autocomplete") ?? "")) return true;
    const labelText = [...(element.labels ?? [])].map((label) => label.textContent).join(" ");
    return sensitiveRegex.test([element.getAttribute("name"), element.id, element.getAttribute("aria-label"), element.getAttribute("placeholder"), labelText].join(" "));
  };

  // The name used for role+name targets. It follows what Playwright's getByRole computes for common elements and
  // leaves out the `name` attribute, which getByRole does not use.
  const accessibleNameOf = (element) => {
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      if (clean(text, 1000)) return clean(text, limits.maxNameChars);
    }
    const ariaLabel = clean(element.getAttribute("aria-label"), limits.maxNameChars);
    if (ariaLabel) return ariaLabel;
    const tag = element.tagName.toLowerCase();
    if (isFormControl(element)) {
      const type = (element.getAttribute("type") ?? "").toLowerCase();
      if (tag === "input" && ["button", "submit", "reset"].includes(type)) return clean(element.value || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : ""), limits.maxNameChars);
      if (tag === "input" && type === "image") return clean(element.getAttribute("alt") ?? element.getAttribute("title"), limits.maxNameChars);
      const labelText = clean([...(element.labels ?? [])].map((label) => label.textContent).join(" "), limits.maxNameChars);
      if (labelText) return labelText;
      return clean(element.getAttribute("title") ?? element.getAttribute("placeholder"), limits.maxNameChars);
    }
    const text = clean(element.textContent, limits.maxNameChars);
    if (text) return text;
    return clean(element.getAttribute("title") ?? element.getAttribute("alt") ?? element.querySelector("img[alt]")?.getAttribute("alt"), limits.maxNameChars);
  };
  const labelTextOf = (element) => {
    if (!isFormControl(element)) return "";
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = clean(labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "), limits.maxNameChars);
      if (text) return text;
    }
    const ariaLabel = clean(element.getAttribute("aria-label"), limits.maxNameChars);
    if (ariaLabel) return ariaLabel;
    return clean([...(element.labels ?? [])].map((label) => label.textContent).join(" "), limits.maxNameChars);
  };
  const ownTextOf = (element) => clean(element.textContent, limits.maxNameChars + 1);

  const cssEscape = (value) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&"));
  const safeCount = (root, selector) => {
    try {
      return root.querySelectorAll(selector).length;
    } catch {
      return -1;
    }
  };
  const safeContains = (root, selector, element) => {
    try {
      return [...root.querySelectorAll(selector)].includes(element);
    } catch {
      return false;
    }
  };
  const testIdOf = (element) => {
    for (const attribute of TEST_ID_ATTRIBUTES) {
      const value = element.getAttribute(attribute);
      if (isSafeAttributeValue(value)) return { attribute, value };
    }
    return null;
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
  // A short structural selector, anchored at the nearest ancestor with an id that is unique on the page.
  const structuralSelectorOf = (element) => {
    const segments = [];
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      if (node !== element && node.id && isSafeAttributeValue(node.id) && document.querySelectorAll(`#${cssEscape(node.id)}`).length === 1) {
        segments.unshift(`#${cssEscape(node.id)}`);
        return segments.join(" > ");
      }
      const tag = node.tagName.toLowerCase();
      if (tag === "html") break;
      const siblings = node.parentElement ? [...node.parentElement.children].filter((sibling) => sibling.tagName === node.tagName) : [node];
      segments.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
    }
    return segments.join(" > ");
  };

  // Candidate selectors for one element, searched inside `root` (the document, or a repeated row/card). Each candidate
  // carries how many elements of `root` it matches (counted the way the plugin's own locators count) and whether
  // the element is one of them. The plugin ranks them and picks the first that is exactly one element.
  const candidatesFor = (element, root) => {
    const found = [];
    const add = (kind, target, matches, same) => found.push({ kind, target, matches, same });
    const role = roleOf(element);
    const name = accessibleNameOf(element);
    const tag = element.tagName.toLowerCase();
    const testId = testIdOf(element);
    if (testId) {
      const selector = `[${testId.attribute}=${quote(testId.value)}]`;
      add("testid", { css: selector }, safeCount(root, selector), safeContains(root, selector, element));
    }
    if (role !== "generic" && name !== "" && name.length <= limits.maxNameChars) {
      const matching = [...root.querySelectorAll(SCAN)].filter((candidate) => isVisible(candidate) && roleOf(candidate) === role && accessibleNameOf(candidate) === name);
      add("role", { role, name, exact: true }, matching.length, matching.includes(element));
    }
    const label = labelTextOf(element);
    if (label !== "" && label.length <= limits.maxNameChars) {
      const matching = [...root.querySelectorAll("input, select, textarea")].filter((candidate) => labelTextOf(candidate) === label);
      add("label", { label, exact: true }, matching.length, matching.includes(element));
    }
    const placeholder = element.getAttribute("placeholder");
    if (isSafeAttributeValue(placeholder) && isFormControl(element)) {
      const selector = `${tag}[placeholder=${quote(placeholder)}]`;
      add("placeholder", { css: selector }, safeCount(root, selector), safeContains(root, selector, element));
    }
    const nameAttribute = element.getAttribute("name");
    if (isSafeAttributeValue(nameAttribute) && isFormControl(element)) {
      const selector = `${tag}[name=${quote(nameAttribute)}]`;
      add("name", { css: selector }, safeCount(root, selector), safeContains(root, selector, element));
    }
    if (element.id && isSafeAttributeValue(element.id)) {
      const selector = `#${cssEscape(element.id)}`;
      add("id", { css: selector }, safeCount(root, selector), safeContains(root, selector, element));
    }
    const text = ownTextOf(element);
    if (text !== "" && text.length <= limits.maxNameChars && !isFormControl(element)) {
      const matching = [...root.querySelectorAll("*")].filter((candidate) => ownTextOf(candidate) === text && ![...candidate.children].some((child) => ownTextOf(child) === text));
      add("text", { text, exact: true }, matching.length, matching.some((candidate) => candidate === element || element.contains(candidate)));
    }
    for (const [attribute, selectorTag] of [["aria-label", ""], ["title", ""], ["alt", ""], ["href", "a"]]) {
      const value = element.getAttribute(attribute);
      if (!isSafeAttributeValue(value)) continue;
      const selector = `${selectorTag || tag}[${attribute}=${quote(value)}]`;
      add("attribute", { css: selector }, safeCount(root, selector), safeContains(root, selector, element));
    }
    if (root === document) {
      const selector = structuralSelectorOf(element);
      add("structural", { css: selector }, safeCount(root, selector), safeContains(root, selector, element));
    } else {
      const selector = scopedStructuralSelector(element, root);
      add("structural", { css: selector }, safeCount(root, selector), safeContains(root, selector, element));
    }
    return found.slice(0, limits.maxCandidates);
  };
  const scopedStructuralSelector = (element, root) => {
    const segments = [];
    for (let node = element; node && node !== root && node.nodeType === 1; node = node.parentElement) {
      const tag = node.tagName.toLowerCase();
      const siblings = node.parentElement ? [...node.parentElement.children].filter((sibling) => sibling.tagName === node.tagName) : [node];
      segments.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
    }
    return segments.join(" > ");
  };

  // The nearest repeated row, list item or card around the element, described by a fragment of text that tells it
  // apart from its siblings, so a target can be scoped with `within` instead of an index.
  const containerOf = (element) => {
    for (let node = element.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const role = containerRoleOf(node);
      if (!role) continue;
      const parent = node.parentElement;
      const siblings = parent ? [...parent.children].filter((sibling) => containerRoleOf(sibling) === role) : [node];
      if (siblings.length < 2) continue;
      const ownName = accessibleNameOf(element).toLowerCase();
      const fragments = [];
      for (const piece of node.querySelectorAll("td, th, a, h1, h2, h3, h4, h5, h6, strong, b, span, p, div, label, li")) {
        if (piece === element || element.contains(piece) || piece.contains(element)) continue;
        const text = clean(piece.textContent, limits.maxNameChars + 1);
        if (text.length < 2 || text.length > limits.maxContainerTextChars || text.toLowerCase() === ownName) continue;
        if (!fragments.includes(text)) fragments.push(text);
      }
      const unique = fragments.find((fragment) => siblings.filter((sibling) => clean(sibling.textContent, 100000).toLowerCase().includes(fragment.toLowerCase())).length === 1);
      if (unique === undefined) continue;
      const everywhere = [...document.querySelectorAll("*")].filter((candidate) => containerRoleOf(candidate) === role && clean(candidate.textContent, 100000).toLowerCase().includes(unique.toLowerCase()));
      return { element: node, role, hasText: unique, matches: everywhere.length };
    }
    return null;
  };

  const describe = (element) => {
    const container = containerOf(element);
    return {
      tag: element.tagName.toLowerCase(),
      role: roleOf(element),
      name: accessibleNameOf(element),
      input_type: isFormControl(element) ? (element.getAttribute("type") ?? element.tagName.toLowerCase()).toLowerCase() : null,
      sensitive: isSensitive(element),
      path: pathOf(element),
      candidates: candidatesFor(element, document),
      container: container ? { role: container.role, has_text: container.hasText, matches: container.matches, candidates: candidatesFor(element, container.element) } : null,
    };
  };

  const hasVisiblePassword = (root) => [...root.querySelectorAll("input[type=password]")].some(isVisible);
  // The form (or the surrounding block) of a login: nothing inside it is recorded, so no password or user name ends up in a workflow.
  const loginContainerOf = (element) => {
    if (element.matches("input[type=password]")) return element.closest("form") ?? element.parentElement ?? element;
    const form = element.closest("form");
    if (form) return hasVisiblePassword(form) ? form : null;
    let depth = 0;
    for (let node = element.parentElement; node && node !== document.body && node !== document.documentElement && depth < 8; node = node.parentElement) {
      if (hasVisiblePassword(node)) return node;
      depth += 1;
    }
    return null;
  };
  const inLogin = (element) => {
    const container = loginContainerOf(element);
    if (!container) return false;
    if (!loginReported) {
      loginReported = true;
      post({ kind: "login_form" });
    }
    return true;
  };

  const interactiveOf = (target) => {
    const element = target?.nodeType === 1 ? target : target?.parentElement;
    if (!element) return null;
    return element.closest(INTERACTIVE) ?? element;
  };
  const effectiveTarget = (event) => interactiveOf(event.composedPath?.()[0] ?? event.target);
  const KEY_NAMES = { " ": "Space", Esc: "Escape", Del: "Delete" };
  const keyNameOf = (event) => {
    const named = KEY_NAMES[event.key] ?? event.key;
    const mainKey = named.length === 1 ? named.toUpperCase() : named;
    const modifiers = [event.ctrlKey && "Control", event.altKey && "Alt", event.metaKey && "Meta", event.shiftKey && "Shift"].filter(Boolean);
    return [...modifiers, mainKey].join("+");
  };

  // Typing is reported once per field, when the person leaves it (or presses Enter in it), with the final value.
  let active = null;
  const flushTyping = (submit) => {
    if (!active) return;
    const { element, sensitive } = active;
    active = null;
    if (!element.isConnected || inLogin(element)) return;
    const raw = element.isContentEditable && !isFormControl(element) ? element.innerText : element.value;
    const message = { kind: "type", el: describe(element), sensitive: sensitive || isSensitive(element), submit: submit === true };
    if (!message.sensitive) message.value = String(raw ?? "").slice(0, limits.maxTypedChars + 1);
    post(message);
  };
  window[flushName] = () => flushTyping(false);

  const onInput = (event) => {
    if (!event.isTrusted) return;
    const element = event.composedPath?.()[0] ?? event.target;
    if (!element || element.nodeType !== 1 || !isTextEntry(element)) return;
    if (active && active.element !== element) flushTyping(false);
    active = { element, sensitive: isSensitive(element) };
  };
  const onFocusOut = (event) => {
    if (!event.isTrusted || !active) return;
    if ((event.composedPath?.()[0] ?? event.target) === active.element) flushTyping(false);
  };
  let pointerTarget = null;
  const onPointerDown = (event) => {
    if (!event.isTrusted || event.button !== 0) return;
    pointerTarget = effectiveTarget(event);
  };
  const onClick = (event) => {
    if (!event.isTrusted || event.button !== 0) return;
    const element = effectiveTarget(event) ?? pointerTarget;
    if (!element || element === document.documentElement || element === document.body) return;
    // A label stands for its control: the control decides what the click means.
    const control = element.tagName.toLowerCase() === "label" ? element.control : null;
    const subject = control ?? element;
    if (active && active.element !== subject) flushTyping(false);
    if (inLogin(subject)) return;
    if (isFileInput(subject)) return post({ kind: "unsupported", what: "file upload" });
    // Focusing a field, ticking a box or opening a drop-down is not a step of its own: typing and `change` carry them.
    if (isTextEntry(subject) || isCheckable(subject) || ["select", "option"].includes(subject.tagName.toLowerCase())) return;
    if (subject.tagName.toLowerCase() === "input" && ["range", "color"].includes((subject.getAttribute("type") ?? "").toLowerCase())) return post({ kind: "unsupported", what: "slider or colour input" });
    post({ kind: "click", el: describe(subject) });
  };
  const onChange = (event) => {
    if (!event.isTrusted) return;
    const element = event.composedPath?.()[0] ?? event.target;
    if (!element || element.nodeType !== 1) return;
    const tag = element.tagName.toLowerCase();
    if (tag !== "select" && !isCheckable(element)) return;
    if (active && active.element !== element) flushTyping(false);
    if (inLogin(element)) return;
    if (tag === "select") {
      if (element.multiple) return post({ kind: "unsupported", what: "multiple-choice list" });
      const chosen = element.selectedOptions[0];
      const option = clean(chosen?.label || chosen?.value, limits.maxNameChars);
      return post({ kind: "select", el: describe(element), option });
    }
    // A radio button can only be checked; a check box is reported with its new state.
    post({ kind: "select", el: describe(element), checked: Boolean(element.checked) });
  };
  const SKIPPED_ALONE = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Dead", "Process", "Unidentified"]);
  const onKeyDown = (event) => {
    if (!event.isTrusted || event.isComposing || event.repeat || SKIPPED_ALONE.has(event.key)) return;
    const element = interactiveOf(event.composedPath?.()[0] ?? event.target);
    const onElement = element && element !== document.body && element !== document.documentElement ? element : null;
    const isEnter = event.key === "Enter";
    const hasCommandModifier = event.ctrlKey || event.altKey || event.metaKey;
    if (isEnter && !hasCommandModifier && onElement) {
      // Enter in a text field submits what was typed; Enter on a button or link is a click the browser reports itself.
      if (active && active.element === onElement) return flushTyping(true);
      if (["button", "a", "summary"].includes(onElement.tagName.toLowerCase()) || ["button", "link"].includes(roleOf(onElement))) return;
      if (onElement.tagName.toLowerCase() === "textarea") return;
      if (isCheckable(onElement) || onElement.tagName.toLowerCase() === "select") return;
      if (inLogin(onElement)) return;
    }
    const isRecorded = isEnter || event.key === "Tab" || event.key === "Escape" || hasCommandModifier;
    if (!isRecorded) return;
    if (active && onElement && active.element === onElement) flushTyping(false);
    else if (active) flushTyping(false);
    if (onElement && inLogin(onElement)) return;
    post({ kind: "press", key: keyNameOf(event), el: onElement && !isSensitive(onElement) ? describe(onElement) : null, sensitive_target: Boolean(onElement && isSensitive(onElement)) });
  };

  const options = { capture: true, passive: true };
  window.addEventListener("input", onInput, options);
  window.addEventListener("focusout", onFocusOut, options);
  window.addEventListener("pointerdown", onPointerDown, options);
  window.addEventListener("click", onClick, options);
  window.addEventListener("change", onChange, options);
  window.addEventListener("keydown", onKeyDown, options);
  window.addEventListener("pagehide", () => flushTyping(false), options);
  window.addEventListener("beforeunload", () => flushTyping(false), options);
}

/** Limits passed to the in-page script (see recorderInPage). */
export const RECORDER_PAGE_LIMITS = Object.freeze({ maxNameChars: 200, maxContainerTextChars: 60, maxAttributeChars: 100, maxCandidates: 16, maxTypedChars: 5000 });
