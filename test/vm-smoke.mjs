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
const target = process.env.TEST_OMARCHY_VERSION || "4.6.3";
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
      await page.keyboard.press("ControlLeft+AltLeft+KeyQ");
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
    if (install) {
      await click("apps");
      const item = page.locator('[data-app="omacharts"]');
      if (round === 1 && (await item.textContent()) === "Install") {
        await item.click();
        await page.locator('[data-app="omacharts"]:enabled').waitFor({ timeout: 180000 });
        console.log((await by("result").textContent()).slice(-900));
      }
      assert.equal(await item.textContent(), "Open");
      await item.click();
      await waitForGuest((data) => /class: .*omacharts/i.test(data), "OmaCharts");
      await snap("app");
      console.log("OmaCharts window verified");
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
