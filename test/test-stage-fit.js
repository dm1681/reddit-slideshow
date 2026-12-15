// The post on screen takes the whole window: scaled up or down to touch an
// edge, never stretched or cropped, and never shrunk for the carousel peeks.

const fs = require("fs");
const http = require("http");
const path = require("path");
const playwright = require("playwright");

const ROOT = path.join(__dirname, "..");
const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".webm": "video/webm" };

const svg = (w, h) =>
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="teal"/></svg>`
  );
const post = (id, mediaUrl, extra = {}) => ({ id, type: "image", title: `Post ${id}`, mediaUrl, ...extra });

const POSTS = [
  post("wide", svg(1600, 900)),
  post("portrait", svg(900, 1600)),
  post("tiny", svg(64, 36)),
  post("panorama", svg(4000, 500)),
  post("gated", svg(1600, 900), { nsfw: true }),
  post("video", "/test/fixtures/audio.webm", { type: "video" }),
];
const SIZES = [[1920, 1080], [1200, 800], [1000, 600], [600, 900]];

async function main() {
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]));
    if (!file.startsWith(ROOT) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await playwright.chromium.launch({ headless: true });

  let passed = 0;
  let failed = 0;
  function assert(condition, name) {
    console.log(`  ${condition ? "✓" : "✗"} ${name}`);
    if (condition) passed++;
    else failed++;
  }

  for (const [width, height] of SIZES) {
    console.log(`Test: ${width}x${height}`);
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    await page.addInitScript((posts) => {
      window.browser = {
        runtime: {
          sendMessage: async () => ({ posts, currentIndex: 0, exhausted: true }),
          onMessage: { addListener() {} },
        },
      };
    }, POSTS);
    await page.goto(`http://127.0.0.1:${server.address().port}/slideshow/slideshow.html`);

    for (const item of POSTS) {
      await page.waitForFunction((t) => document.getElementById("post-title").textContent === t, item.title);
      if (item.id === "gated") {
        const gate = await page.evaluate(() => ({
          media: !!document.querySelector("#content-container img"),
          room: document.body.classList.contains("peek-room"),
        }));
        assert(!gate.media && gate.room, "gated: no media on the page, peeks shown");
      } else {
        await page.waitForFunction(() => {
          const m = document.querySelector("#content-container > img, #content-container > video");
          // Not mid-entrance: the stage is transformed while it turns in.
          const settled = !/\bfx-/.test(m && m.parentNode.className);
          return m && settled && (m.naturalWidth || m.videoWidth);
        });
        const m = await page.evaluate(() => {
          const el = document.querySelector("#content-container > img, #content-container > video");
          const peeks = [...document.querySelectorAll(".peek")].map((p) => p.getBoundingClientRect());
          return {
            box: el.getBoundingClientRect().toJSON(),
            fit: getComputedStyle(el).objectFit,
            ratio: (el.naturalWidth || el.videoWidth) / (el.naturalHeight || el.videoHeight),
            peeks: peeks.filter((r) => r.width > 0).map((r) => [r.left, r.right]),
          };
        });
        const full = m.box.x === 0 && m.box.y === 0 && m.box.width === width && m.box.height === height;
        assert(full && m.fit === "contain", `${item.id}: fills the window, undistorted`);
        const picture = Math.min(width, height * m.ratio);
        const left = (width - picture) / 2;
        assert(
          m.peeks.every(([l, r]) => r <= left || l >= left + picture),
          `${item.id}: no peek covers the picture (${m.peeks.length} shown)`
        );
      }
      await page.keyboard.press("ArrowRight");
    }
    await page.close();
  }

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
