#!/usr/bin/env node
// Assemble the Chrome / Brave (Manifest V3) build in dist/chrome/.
//
// The Firefox add-on is the repo root itself, with its MV2 manifest.json. The
// Chrome build is the same runtime source plus chrome/manifest.json (MV3) and
// chrome/service-worker.js, copied side by side so neither browser's manifest
// has to know about the other. Load the result unpacked:
// brave://extensions (or chrome://extensions) → Developer mode → Load unpacked
// → dist/chrome.
//
// Usage: node scripts/build-chrome.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "dist", "chrome");

// Runtime source only — the same set web-ext ships in the XPI.
// test/test-chrome-sync.js fails if the XPI gains a folder that is missing here.
export const RUNTIME_DIRS = ["background", "content", "popup", "slideshow", "icons", "compat"];
const CHROME_FILES = ["manifest.json", "service-worker.js"];

// Imported by the sync test for RUNTIME_DIRS; builds only when run directly.
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) build();

function build() {

  const firefox = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const chrome = JSON.parse(fs.readFileSync(path.join(ROOT, "chrome", "manifest.json"), "utf8"));

  // manifest.json is the version source of truth (npm run bump writes both), so
  // a drift here means the two builds would ship different numbers.
  if (chrome.version !== firefox.version) {
    console.error(
      `chrome/manifest.json is at ${chrome.version} but manifest.json is at ${firefox.version}.\n` +
        "Run `npm run bump` (it updates both) or fix chrome/manifest.json by hand."
    );
    process.exit(1);
  }

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  for (const dir of RUNTIME_DIRS) {
    fs.cpSync(path.join(ROOT, dir), path.join(OUT, dir), { recursive: true });
  }
  for (const file of CHROME_FILES) {
    fs.copyFileSync(path.join(ROOT, "chrome", file), path.join(OUT, file));
  }

  console.log(`Chrome build v${chrome.version} written to ${path.relative(ROOT, OUT)}`);
  console.log("Load it unpacked: brave://extensions → Developer mode → Load unpacked → dist/chrome");
}
