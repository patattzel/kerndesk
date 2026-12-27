// Run against the disposable KERNDESK_LOCAL container on the CI runner.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { setTimeout as delay } from "node:timers/promises";

const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 840 } });
  const page = await context.newPage();
  page.on("pageerror", e => console.error(e.message));
  page.on("response", r => { if (r.status() >= 400) console.error(r.status(), new URL(r.url()).pathname); });
  url.searchParams.set("desktop", "studio");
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
  // Exercise the browser catalog against the signed-in desktop, including
  // real Wayland windows. This container and its home are disposable.
  const apps = page.getByRole("button", { name: "Apps", exact: true });
  const catalog = page.getByRole("dialog", { name: "App catalog" });
  const button = name => catalog.getByRole("button", { name, exact: true });
  const names = ["Hype", "OmaCharts", "OmaFeed", "OmaDesign"];
  page.on("response", async res => {
    if (res.url().endsWith("/api/desktop/apps") && !res.ok()) console.error(await res.text());
  });
  const link = id => post("exec", { argv: ["test", "-r", ".local/share/applications/kerndesk-" + id + ".desktop"] });
  await apps.click();
  for (const name of names) {
    const id = name.toLowerCase();
    assert.notEqual((await link(id)).code, 0);
    await button("Add " + name).click({ timeout: 7000 });
    await button("Open " + name).waitFor({ timeout: 7000 });
    assert.equal((await link(id)).code, 0);
  }
  assert.ok(await catalog.locator("img").evaluateAll(images =>
    images.length === 4 && images.every(img => img.complete && img.naturalWidth > 0)));
  await page.keyboard.press("Escape");
  await catalog.waitFor({ state: "hidden" });
  assert.ok(await previous.evaluate(el => el.isConnected), "adding apps must preserve the stream");
  await page.reload();
  const take = page.locator("#take-over");
  await desktop.or(take).filter({ visible: true }).first().waitFor();
  if (await take.isVisible()) await take.click();
  await desktop.waitFor();
  for (const name of names) {
    const id = name.toLowerCase();
    await apps.click();
    await button("Open " + name).click({ timeout: 7000 });
    await catalog.waitFor({ state: "hidden", timeout: 10000 });
    let windows = "";
    for (let i = 0; i < 30; i++) {
      await delay(500);
      windows = (await post("exec", { argv: ["wlrctl", "toplevel", "list"] })).stdout;
      if (windows.toLowerCase().includes(id)) break;
    }
    assert.ok(windows.toLowerCase().includes(id), name + " window missing. Found " + windows);
    console.log("Verified catalog window", name);
    await apps.click();
    await button("Remove " + name).click();
    await button("Add " + name).waitFor({ timeout: 7000 });
    assert.notEqual((await link(id)).code, 0);
    assert.ok((await post("exec", { argv: ["wlrctl", "toplevel", "list"] })).stdout.toLowerCase().includes(id));
    await page.keyboard.press("Escape");
    await post("exec", { argv: ["pkill", "-x", id] });
  }
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 720 });
    assert.ok(await page.locator("#topbar").evaluate(bar => bar.scrollWidth <= bar.clientWidth));
    await apps.click();
    await button("Add OmaDesign").waitFor();
    assert.ok(await catalog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await button("Close app catalog").click();
  }
  const second = await context.newPage();
  await second.goto(url.href);
  await second.locator("#take-over").waitFor();
  assert.ok(await desktop.isVisible());
  assert.ok(await second.locator("#desktop-frame").isHidden());
  await second.locator("#take-over").click();
  await take.waitFor();
  await second.locator("#desktop-frame").waitFor();
  assert.ok(await desktop.isHidden());
  await second.close();
  console.log("Verified explicit Studio handoff in the container");
} finally {
  await browser.close();
}
