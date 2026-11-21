// Keeps the Chrome / Brave build (chrome/manifest.json, scripts/build-chrome.mjs)
// in step with the Firefox add-on (manifest.json, what web-ext ships). Both run
// the same source, so the ways they can drift apart are the manifests and the
// list of folders the Chrome build copies. Each check names the file to fix.
// Run via: node test/test-chrome-sync.js

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..");
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
const firefox = readJson("manifest.json");
const chrome = readJson("chrome/manifest.json");

// Chrome-only additions that are allowed, and why.
const CHROME_ONLY_PERMISSIONS = ["storage"]; // storage.session: the service-worker session restore
const SHIM = "compat/browser-shim.js"; // loaded first in every Chrome content script

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`);
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a) => [...a].sort();

(async () => {
  console.log("Test: chrome/manifest.json matches manifest.json");
  for (const key of ["version", "name", "description", "icons"]) {
    check(`${key} matches`, same(chrome[key], firefox[key]), `firefox ${JSON.stringify(firefox[key])} vs chrome ${JSON.stringify(chrome[key])}`);
  }

  const isHost = (p) => p.includes("://") || p === "<all_urls>";
  const ffHosts = firefox.permissions.filter(isHost);
  const ffApis = firefox.permissions.filter((p) => !isHost(p));
  check("host permissions match", same(sorted(chrome.host_permissions || []), sorted(ffHosts)),
    `firefox ${JSON.stringify(ffHosts)} vs chrome ${JSON.stringify(chrome.host_permissions)}`);
  check("API permissions match (plus the allowed Chrome-only ones)",
    same(sorted(chrome.permissions), sorted([...ffApis, ...CHROME_ONLY_PERMISSIONS])),
    `expected ${JSON.stringify(sorted([...ffApis, ...CHROME_ONLY_PERMISSIONS]))}, chrome has ${JSON.stringify(sorted(chrome.permissions))}`);

  const ba = firefox.browser_action || {};
  const act = chrome.action || {};
  check("toolbar popup and title match",
    act.default_popup === ba.default_popup && act.default_title === ba.default_title && same(act.default_icon, ba.default_icon));

  const ffCs = firefox.content_scripts || [];
  const crCs = chrome.content_scripts || [];
  const expectCs = ffCs.map((cs) => ({ ...cs, js: [SHIM, ...(cs.js || [])] }));
  check(`content scripts match (Chrome adds ${SHIM} first)`, same(crCs, expectCs),
    `expected ${JSON.stringify(expectCs)}\n      chrome has ${JSON.stringify(crCs)}`);

  const ffWar = sorted(firefox.web_accessible_resources || []);
  const crWar = sorted((chrome.web_accessible_resources || []).flatMap((w) => w.resources));
  check("web-accessible resources match", same(crWar, ffWar), `firefox ${JSON.stringify(ffWar)} vs chrome ${JSON.stringify(crWar)}`);
  const contentMatches = sorted([...new Set(ffCs.flatMap((cs) => cs.matches))]);
  const warMatches = sorted([...new Set((chrome.web_accessible_resources || []).flatMap((w) => w.matches))]);
  check("web-accessible resources open to the content-script sites", same(warMatches, contentMatches),
    `content scripts run on ${JSON.stringify(contentMatches)}, chrome WAR matches ${JSON.stringify(warMatches)}`);

  console.log("Test: the Chrome build copies everything the Firefox XPI ships");
  const { RUNTIME_DIRS } = await import(pathToFileURL(path.join(ROOT, "scripts", "build-chrome.mjs")).href);
  const { ignoreFiles } = require(path.join(ROOT, "web-ext-config.cjs"));
  const ignored = new Set(ignoreFiles);
  const gitIgnored = (name) => {
    try {
      execFileSync("git", ["check-ignore", "-q", name], { cwd: ROOT });
      return true;
    } catch {
      return false;
    }
  };
  const shipped = fs
    .readdirSync(ROOT)
    .filter((n) => !n.startsWith(".") && n !== "manifest.json" && !ignored.has(n))
    .filter((n) => !(n.endsWith(".md") && ignored.has("*.md")))
    .filter((n) => !gitIgnored(n));
  const missing = shipped.filter((n) => !RUNTIME_DIRS.includes(n));
  check("every shipped top-level entry is in RUNTIME_DIRS", missing.length === 0,
    `${JSON.stringify(missing)} ship in the XPI but not in dist/chrome: add them to RUNTIME_DIRS in scripts/build-chrome.mjs, or to ignoreFiles in web-ext-config.cjs`);
  const extra = RUNTIME_DIRS.filter((n) => !fs.existsSync(path.join(ROOT, n)));
  check("every RUNTIME_DIRS entry exists", extra.length === 0, `missing: ${JSON.stringify(extra)}`);

  const ffBg = (firefox.background && firefox.background.scripts) || [];
  const sw = fs.readFileSync(path.join(ROOT, "chrome", "service-worker.js"), "utf8");
  const notImported = ffBg.filter((s) => !sw.includes(`"${s}"`));
  check("service worker imports every Firefox background script", notImported.length === 0,
    `add ${JSON.stringify(notImported)} to importScripts in chrome/service-worker.js`);

  console.log(`\n--- Results: ${passed} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
})();
