// Run only against a disposable loopback gateway with an empty data directory.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";
const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.protocol, "http:");
const output = "managed-test-results/output/playwright";
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const install = process.argv.includes("--install");
const target = "4.6.3";
async function run(round) {
  const context = await browser.newContext({ viewport: { width: 1152, height: 762 } });
  const page = await context.newPage();
  const by = (id) => page.locator("#" + id);
  const click = (id) => by(id).click({ timeout: 15000 });
  const snap = (name) => page.screenshot({ path: output + "/" + round + "-" + name + ".png" });
  const started = Date.now();
  page.on("pageerror", (e) => console.error(e.message.replace(/lease=[^ ]+/g, "lease=[hidden]")));
  const check = async () => {
    await click("details");
    await click("check");
    await page.locator("#check:enabled").waitFor({ timeout: 30000 });
    const data = await by("probe").textContent();
    await page.keyboard.press("Escape");
    await page.locator("canvas:focus").waitFor({ timeout: 3000 });
    return data;
  };
  const waitForGuest = async (predicate, description) => {
    const end = Date.now() + 50000;
    await page.waitForTimeout(600);
    let data;
    do {
      data = await check();
      if (predicate(data)) return data;
      await page.waitForTimeout(1600);
    } while (Date.now() < end);
    assert.fail(description + " did not appear. " + data);
  };
  try {
    await page.goto(url.href);
    await page.locator("#choose-desktop a").click({ timeout: 5000 });
    await page.locator("body[data-ready], #retry:visible").first().waitFor({ timeout: 180000 });
    assert.ok(await by("loading").isHidden(), await by("phase").textContent());
    console.log("Boot", round, (Date.now() - started) / 1000, "s");
    const data = await check();
    console.log(data.slice(0, 700));
    assert.match(data, /aarch64[\s\S]*User ID 1000[\s\S]*Guest sudo ID 0/);
    assert.ok((await by("log").textContent()).includes("omarchy " + target));
    await snap("desktop");
    if (round === 1) {
      const other = await page.context().newPage();
      await other.goto(new URL("/omarchy.html", url).href);
      await other
        .getByText("This account already has an open desktop.", { exact: true })
        .waitFor({ timeout: 8000 });
      await other.close();
      await click("term");
      await waitForGuest(
        (data) => (data.match(/class: kerndesk-terminal/g) || []).length >= 2,
        "Second terminal",
      );
      console.log("Second terminal opened");
      await page.locator("canvas").press("ControlLeft+AltLeft+KeyQ", { delay: 100 });
      await waitForGuest(
        (data) => (data.match(/class: kerndesk-terminal/g) || []).length === 1,
        "One terminal after Super+Q",
      );
      console.log("Close shortcut verified");
      await page.locator("#menu:enabled").waitFor({ timeout: 150000 });
      console.log("Menu available", (Date.now() - started) / 1000, "s");
      assert.match(await by("log").textContent(), /Omarchy menu ready/);
      await click("menu");
      const layers = await waitForGuest((data) => /namespace: omarchy-menu/.test(data), "Menu");
      assert.match(layers, /namespace: omarchy-bar/);
      await snap("menu");
      console.log("Native bar, menu and second terminal verified");
      await page.keyboard.press("Escape");
      await waitForGuest((data) => !/namespace: omarchy-menu/.test(data), "Dismissed menu");
    }
    if (round === 1) {
      await page.locator("canvas").press("ControlLeft+AltLeft+Enter", { delay: 100 });
      await waitForGuest((d) => (d.match(/class: kerndesk-terminal/g) || []).length === 2, "Keyboard terminal");
      await snap("split");
      await page.locator("canvas").press("ControlLeft+AltLeft+KeyQ", { delay: 100 });
      await waitForGuest(
        (d) => (d.match(/class: kerndesk-terminal/g) || []).length === 1,
        "Close extra terminal",
      );
      console.log("Tiled windows, keyboard terminal, and close verified");
    }
    // A mapped app window alone can hide a broken D-Bus activation environment.
    // Use a fresh session for each app so both exercise a cold portal.
    const media = round === 1 ? "omaview" : "omacut";
    const canvas = page.locator("canvas");
    await canvas.press("ControlLeft+AltLeft+KeyD", { delay: 100 });
    await page.waitForTimeout(1800);
    await page.keyboard.type(media, { delay: 100 });
    await page.keyboard.press("Enter");
    await waitForGuest(d => d.includes("class: " + media), media);
    // Omaview floats in the middle, Omacut tiles next to the first terminal.
    const bounds = await canvas.boundingBox();
    assert.ok(bounds);
    await canvas.click({ position: {
      x: bounds.width * (round === 1 ? 0.5 : 0.75),
      y: bounds.height * 0.53,
    } });
    await waitForGuest(d => d.includes("class: folio-chooser"), media + " file chooser");
    await snap(media + "-chooser");
    await page.keyboard.press("Escape");
    await waitForGuest(d => !d.includes("class: folio-chooser"), "Dismiss file chooser");
    await canvas.press("ControlLeft+AltLeft+KeyQ", { delay: 100 });
    await waitForGuest(d => !d.includes("class: " + media), "Close " + media);
    console.log("Verified native file chooser", media);
    if (install) {
      for (const app of ["omacharts", "hype", "omafeed", "omadesign"]) {
        await click("apps");
        const item = page.locator('[data-app="' + app + '"]');
        if (round === 1 && (await item.textContent()) === "Install") {
          const time = Date.now();
          await item.click();
          await page.locator('[data-app="' + app + '"]:enabled').waitFor({ timeout: 280000 });
          console.log((await by("result").textContent()).slice(-600), (Date.now() - time) / 1000 + " s");
        }
        assert.equal(await item.textContent(), "Open");
        if (round === 2 && app !== "omacharts") {
          await page.keyboard.press("Escape");
          console.log("Package retained", app);
          continue;
        }
        await item.click();
        const re = new RegExp("class: .*" + app, "i");
        await waitForGuest((data) => re.test(data), app);
        await page.waitForTimeout(5000);
        await snap(app);
        console.log("Window verified", app);
        await page.locator("canvas").press("ControlLeft+AltLeft+KeyQ", { delay: 100 });
        await waitForGuest((data) => !re.test(data), "Closed " + app);
      }
    }
    await click("save");
    await page.locator("#state").filter({ hasText: "Saved " }).waitFor({ timeout: 90000 });
    console.log((await by("log").textContent()).match(/Saved \d+ bytes/g));
    await click("studio");
    await page.waitForURL("**/?desktop=studio", { timeout: 90000 });
    assert.equal((await (await page.request.get(new URL("/api/vm/status", url).href)).json()).active, false);
  } catch (error) {
    await snap("failure");
    console.error(
      (
        await by("probe")
          .textContent({ timeout: 2000 })
          .catch(() => "")
      ).slice(0, 400),
    );
    console.error(
      (
        await by("log")
          .textContent({ timeout: 2000 })
          .catch(() => "")
      ).slice(-1000),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide"))).catch(() => {});
    throw error;
  } finally {
    await page.context().close();
  }
}
try {
  await run(1);
  await run(2);
} finally {
  await browser.close();
}
