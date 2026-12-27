// Run against the disposable KERNDESK_LOCAL container on the CI runner.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { setTimeout as delay } from "node:timers/promises";

const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 840 } });
  page.on("pageerror", e => console.error(e.message));
  page.on("response", r => { if (r.status() >= 400) console.error(r.status(), new URL(r.url()).pathname); });
  await page.goto(url.href);
  const desktop = page.locator("#desktop-frame");
  await desktop.waitFor({ state: "visible", timeout: 15000 });
  // Measure the inner Wayland compositor, not just the HTML canvas. A quarter-sized
  // desktop can otherwise pass a browser-only test even with a 1280x800 stream.
  for (const width of [1360, 1152]) {
    await page.setViewportSize({ width, height: 840 });
    const frame = await desktop.boundingBox();
    let actual;
    for (let attempt = 0; attempt < 16; attempt++) {
      await delay(750);
      const response = await page.request.post(new URL("/api/desktop/screenshot", url).href, { data: {} });
      const { width: w, height: h, error } = await response.json();
      actual = error ?? [w, h];
      if (Math.abs(w - frame.width) < 16 && Math.abs(h - frame.height) < 16) break;
    }
    console.log("Browser frame", frame, "guest capture", actual);
    assert.ok(Math.abs(actual[0] - frame.width) < 16 && Math.abs(actual[1] - frame.height) < 16);
  }
} finally {
  await browser.close();
}
