// Chrome / Brave (Manifest V3) background entry point.
//
// MV3 runs the background as a service worker, which cannot take a list of
// scripts the way Firefox's MV2 `background.scripts` does. The shim goes first
// so background.js finds a promise-based `browser` already defined.
importScripts("compat/browser-shim.js", "background/background.js");
