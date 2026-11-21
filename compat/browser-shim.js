// Lets code written against Firefox's `browser.*` API run in Chrome and Brave (Manifest V3).
// In Firefox `browser` already exists and this file does nothing.
//
// Chrome's `chrome.*` already returns promises in MV3, so only two gaps need closing:
// - runtime.onMessage: Firefox takes a listener's returned Promise as its reply. Chrome ignores
//   it and needs sendResponse plus `return true`, so listeners are wrapped to do that.
// - browserAction: MV3 renamed it to `action`.
//
// Recent Chromium (145 at least) defines a `browser` of its own, without either of the above, so the
// test is the extension URL scheme, not whether `browser` exists; Chromium's is replaced. (Firefox's
// content scripts lack runtime.getBrowserInfo, so that is not a safe test for Firefox.)
(() => {
  const chromium = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL("").startsWith("chrome-extension:");
  if (!chromium) return;

  const wrapped = new WeakMap(); // listener as the caller passed it -> the wrapper Chrome holds

  function wrap(listener) {
    let w = wrapped.get(listener);
    if (!w) {
      w = (message, sender, sendResponse) => {
        const result = listener(message, sender);
        if (!result || typeof result.then !== "function") return false; // no reply from this listener
        result.then(sendResponse, (e) => {
          console.error("onMessage listener failed:", e);
          sendResponse(undefined);
        });
        return true; // keep the channel open for the async reply
      };
      wrapped.set(listener, w);
    }
    return w;
  }

  const ev = chrome.runtime.onMessage;
  const onMessage = {
    addListener: (l) => ev.addListener(wrap(l)),
    removeListener: (l) => ev.removeListener(wrapped.get(l) || l),
    hasListener: (l) => ev.hasListener(wrapped.get(l) || l),
  };

  const bound = (t, k) => (typeof t[k] === "function" ? t[k].bind(t) : t[k]);
  const runtime = new Proxy(chrome.runtime, {
    get: (t, k) => (k === "onMessage" ? onMessage : bound(t, k)),
  });

  globalThis.browser = new Proxy(chrome, {
    get: (t, k) => {
      if (k === "runtime") return runtime;
      if (k === "browserAction") return t.action;
      return t[k];
    },
  });
})();
