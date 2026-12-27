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
  // In 0.3.1 a full Waybar reload killed processes started by dock clicks.
  // Start a real terminal in Studio, switch themes and check the same process.
  const post = async (path, data) => {
    const response = await page.request.post(new URL("/api/desktop/" + path, url).href, { data });
    assert.ok(response.ok(), path + " returned HTTP " + response.status());
    return response.json();
  };
  const frame = await desktop.boundingBox();
  assert.ok(frame);
  const monitor = await post("exec", { argv: ["/usr/bin/btop", "--version"] });
  assert.equal(monitor.code, 0, "btop must run as an unprivileged desktop user");
  const nvim = await post("exec", {
    argv: ["sh", "-c", 'p="$HOME/.config/nvim/lua/plugins/theme.lua"; test ! -L "$p" || test -r "$p"']
  });
  assert.equal(nvim.code, 0, "the stock Neovim theme must resolve inside the desktop");
  console.log("Checked unprivileged btop and Neovim theme link");
  for (const id of ["hype", "omacharts", "omafeed", "omadesign"]) {
    const check = await post("exec", {argv: ["bash", "-c",
      `/usr/local/bin/kerndesk-catalog-app ${id} >"$TMPDIR/launch.log" 2>&1 & pid=$!; sleep 6; wlrctl toplevel list; kill $pid; head -c 1000 "$TMPDIR/launch.log"`]});
    console.log(id,check.stdout,check.stderr);
  }
  const terminal = async () => (await post("exec", { argv: ["pgrep", "-x", "foot"] })).stdout.trim();
  assert.equal(await terminal(), "");
  await post("actions", {
    actions: [{ kind: "pointer", type: "click", x: Math.round(frame.width / 2) - 76,
      y: Math.round(frame.height) - 30, button: "left" }],
    settleMs: 500
  });
  let pid = await terminal();
  for (let i = 0; i < 10 && !pid; i++) {
    await delay(200);
    pid = await terminal();
  }
  assert.match(pid, /^\d+$/, "Foot should launch from the dock");
  await post("theme", { theme: "everforest" });
  await delay(1200);
  assert.equal(await terminal(), pid, "theme changes must preserve dock-launched windows");
  console.log("Dock-launched Foot survived the theme change");
  const session = page.locator("#session-btn");
  const stream = desktop.contentFrame().locator("body");
  await stream.waitFor();
  const previous = await stream.elementHandle();
  await session.click();
  await page.locator("#api-btn").click();
  assert.equal(await page.locator("#token-scope-select").inputValue(), "read");
  assert.equal(await page.locator("#token-ttl-select").inputValue(), "30");
  await page.keyboard.press("Escape");
  await page.locator("#api-modal").waitFor({ state: "hidden" });
  await session.click();
  const dialog = page.waitForEvent("dialog", { timeout: 4000 }).then(async d => {
    assert.equal(d.type(), "confirm");
    await d.dismiss();
  });
  await Promise.all([dialog, page.locator("#stop-btn").click()]);
  assert.ok(await previous.evaluate(el => el.isConnected), "cancelling stop must preserve the stream");
  await page.setViewportSize({ width: 375, height: 720 });
  assert.ok(await page.locator("#topbar").evaluate(bar => bar.scrollWidth <= bar.clientWidth));
} finally {
  await browser.close();
}
