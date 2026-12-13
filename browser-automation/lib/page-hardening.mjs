/**
 * An init script that every page, frame and popup of a browser context runs
 * BEFORE any of its own scripts, and that is carried into every worker.
 *
 * It removes the APIs that open connections the egress proxy cannot police:
 * - WebRTC (`RTCPeerConnection` & co.) sends UDP straight from the renderer,
 *   around any HTTP proxy, to whatever STUN/TURN server or remote candidate a
 *   page names, including local addresses;
 * - WebSocket / WebSocketStream / WebTransport: a `wss:` socket is an opaque
 *   CONNECT tunnel to the proxy, so it could not be refused once allowed.
 *
 * Init scripts do not run in workers, so `Worker` and `SharedWorker` are
 * replaced with wrappers that start the worker from a blob whose first code is
 * this same script (nested workers are wrapped again from inside). Values the
 * wrapper relies on (Blob, URL.createObjectURL, JSON.stringify, the original
 * constructors) are captured before page scripts run, so a page cannot swap them.
 *
 * Known side effects (acceptable for read-only browsing): inside a wrapped
 * worker `self.location` is the wrapper's blob URL, so relative URLs used by the
 * worker script resolve against it and fail; `URL.revokeObjectURL` is delayed by
 * 30 s so a page may revoke a worker's blob URL right after `new Worker(...)`.
 *
 * The browser-wide `--force-webrtc-ip-handling-policy` switch (browser-session.mjs)
 * is a second, independent lock on WebRTC UDP.
 *
 * Secure-WebSocket variant (`buildHardeningArgument({ allowedWebSocketHosts })`, used by
 * plugins that act on hosts the owner allowlists): `WebSocket` stays, wrapped so that
 * only `wss:` URLs to a listed host can be constructed; `ws:` and every other host throw
 * a `SecurityError`. `WebSocketStream`, `WebTransport` and WebRTC stay removed. The proxy
 * still refuses plaintext `ws:` tunnels and internal addresses, so this wrapper adds the
 * host allowlist the proxy cannot apply to an opaque TLS tunnel. It is in-page
 * enforcement (defence in depth), not a network boundary.
 */

/** Globals deleted from every window and worker scope. */
export const BLOCKED_GLOBALS = [
  "WebSocket", "WebSocketStream", "WebSocketError", "WebTransport", "WebTransportError",
  "RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate",
  "RTCRtpSender", "RTCRtpReceiver", "RTCRtpTransceiver", "RTCDtlsTransport", "RTCIceTransport", "RTCSctpTransport",
  "RTCCertificate", "RTCDTMFSender", "RTCRtpScriptTransform", "RTCEncodedAudioFrame", "RTCEncodedVideoFrame",
];

/**
 * Arguments for `context.addInitScript(hardenScopeInPage, ...)`.
 *
 * @param options - Variant options (object, optional)
 * @param options.allowedWebSocketHosts - Hosts a `wss:` WebSocket may open: exact names or `*.example.com`
 *   (subdomains only). Omit for the default, which removes WebSocket entirely; an empty array keeps the
 *   wrapper but allows no host (string[])
 * @returns `{blockedGlobals, hardeningSource, allowedWebSocketHosts}` (object)
 */
export function buildHardeningArgument({ allowedWebSocketHosts = null } = {}) {
  const allowsWebSockets = Array.isArray(allowedWebSocketHosts);
  return {
    blockedGlobals: allowsWebSockets ? BLOCKED_GLOBALS.filter((globalName) => globalName !== "WebSocket") : BLOCKED_GLOBALS,
    hardeningSource: hardenScopeInPage.toString(),
    allowedWebSocketHosts: allowsWebSockets ? allowedWebSocketHosts.map((host) => String(host).toLowerCase()) : null,
  };
}

/**
 * Runs inside the page (and, as source text, inside workers). Self-contained:
 * Playwright and the worker wrapper serialise its source.
 *
 * @param argument - From buildHardeningArgument (object)
 * @returns nothing
 */
export function hardenScopeInPage({ blockedGlobals, hardeningSource, allowedWebSocketHosts }) {
  const scope = globalThis;
  for (const globalName of blockedGlobals) {
    try {
      delete scope[globalName];
    } catch {}
    if (globalName in scope) {
      try {
        Object.defineProperty(scope, globalName, { value: undefined, writable: false, configurable: false });
      } catch {}
    }
  }
  const captured = {
    Blob: scope.Blob,
    UrlConstructor: scope.URL,
    createObjectUrl: scope.URL?.createObjectURL,
    revokeObjectUrl: scope.URL?.revokeObjectURL,
    setTimer: scope.setTimeout,
    stringify: JSON.stringify,
    apply: Reflect.apply,
    construct: Reflect.construct,
    defineProperty: Object.defineProperty,
    SecurityErrorConstructor: scope.DOMException,
  };
  if (Array.isArray(allowedWebSocketHosts)) wrapWebSocket();
  if (!captured.Blob || !captured.createObjectUrl) return;
  const quote = (value) => captured.apply(captured.stringify, JSON, [String(value)]);
  const singlePartIterable = (part) => {
    // Own iterator: the Blob constructor must not use the (page-replaceable) Array iterator.
    const parts = {};
    parts[Symbol.iterator] = () => {
      let isDone = false;
      return { next: () => (isDone ? { done: true, value: undefined } : ((isDone = true), { done: false, value: part })) };
    };
    return parts;
  };
  const toBlobUrl = (source) =>
    captured.apply(captured.createObjectUrl, captured.UrlConstructor, [new captured.Blob(singlePartIterable(source), { type: "text/javascript" })]);
  const prelude = `(${hardeningSource})(${captured.apply(captured.stringify, JSON, [{ blockedGlobals, hardeningSource, allowedWebSocketHosts }])});\n`;
  const preludeUrl = toBlobUrl(prelude);
  const buildWrapperUrl = (scriptUrl, isModule) =>
    toBlobUrl(isModule ? `import ${quote(preludeUrl)};\nimport ${quote(scriptUrl)};\n` : `${prelude}importScripts(${quote(scriptUrl)});\n`);
  const resolveScriptUrl = (scriptUrl) => {
    try {
      return new captured.UrlConstructor(String(scriptUrl), scope.location.href).href;
    } catch {
      return String(scriptUrl);
    }
  };
  const wrapWorkerConstructor = (constructorName) => {
    const OriginalWorker = scope[constructorName];
    if (typeof OriginalWorker !== "function") return;
    const WrappedWorker = function (scriptUrl, options) {
      if (!new.target) throw new TypeError(`Failed to construct '${constructorName}': Please use the 'new' operator.`);
      const workerOptions = typeof options === "string" ? { name: options } : { ...(options ?? {}) };
      const isModule = workerOptions.type === "module";
      const safeOptions = { name: workerOptions.name === undefined ? "" : String(workerOptions.name), type: isModule ? "module" : "classic" };
      if (workerOptions.credentials !== undefined) safeOptions.credentials = String(workerOptions.credentials);
      return captured.construct(OriginalWorker, [buildWrapperUrl(resolveScriptUrl(scriptUrl), isModule), safeOptions], new.target);
    };
    WrappedWorker.prototype = OriginalWorker.prototype;
    captured.defineProperty(OriginalWorker.prototype, "constructor", { value: WrappedWorker, writable: true, configurable: true });
    captured.defineProperty(scope, constructorName, { value: WrappedWorker, writable: true, configurable: true });
  };
  wrapWorkerConstructor("Worker");
  wrapWorkerConstructor("SharedWorker");
  if (captured.revokeObjectUrl) {
    scope.URL.revokeObjectURL = (objectUrl) => {
      captured.setTimer(() => captured.apply(captured.revokeObjectUrl, captured.UrlConstructor, [objectUrl]), 30000);
    };
  }

  // Hoisted: only called when the variant asks for it. Self-contained like the rest of this function.
  function wrapWebSocket() {
    const OriginalWebSocket = scope.WebSocket;
    if (typeof OriginalWebSocket !== "function") return;
    const refuse = (reason) => {
      throw new captured.SecurityErrorConstructor(`WebSocket refused: ${reason}`, "SecurityError");
    };
    const isHostAllowed = (hostname) =>
      allowedWebSocketHosts.some((pattern) => (pattern.startsWith("*.") ? hostname.length > pattern.length - 1 && hostname.endsWith(pattern.slice(1)) : hostname === pattern));
    const WrappedWebSocket = function (url, protocols) {
      if (!new.target) throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator.");
      let parsed;
      try {
        parsed = new captured.UrlConstructor(String(url), scope.location.href);
      } catch {
        throw new captured.SecurityErrorConstructor("The URL is invalid.", "SyntaxError");
      }
      const scheme = parsed.protocol === "https:" ? "wss:" : parsed.protocol === "http:" ? "ws:" : parsed.protocol;
      if (scheme !== "wss:") refuse("only wss: connections are allowed");
      if (parsed.username || parsed.password) refuse("a URL with credentials is not allowed");
      if (!isHostAllowed(parsed.hostname.toLowerCase())) refuse("the host is not on the allowlist");
      const constructorArguments = protocols === undefined ? [parsed.href] : [parsed.href, protocols];
      return captured.construct(OriginalWebSocket, constructorArguments, new.target);
    };
    WrappedWebSocket.prototype = OriginalWebSocket.prototype;
    for (const constantName of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
      captured.defineProperty(WrappedWebSocket, constantName, { value: OriginalWebSocket[constantName] });
    }
    captured.defineProperty(OriginalWebSocket.prototype, "constructor", { value: WrappedWebSocket, writable: true, configurable: true });
    captured.defineProperty(scope, "WebSocket", { value: WrappedWebSocket, writable: true, configurable: true });
  }
}
