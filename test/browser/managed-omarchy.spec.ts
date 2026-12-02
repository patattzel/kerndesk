import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createApp } from "../../src/server/app.js";
import { legacyImage, ManagedDisks, managedImage } from "../../src/server/managed-disks.js";
import { SafeWispServer } from "../../src/server/safe-wisp.js";

test("persists Omarchy browser desktop across fresh browser contexts via atomic Cloudron sync and backup", async ({ browser }, info) => {
  const webRoot = resolve("dist/web");
  const preferredImage = join(webRoot, "distros", managedImage);
  const prebuilt = await access(preferredImage).then(() => true, () => false);
  const image = prebuilt ? preferredImage : join(webRoot, "distros", legacyImage);
  const hasImage = await access(image).then(() => true, () => false);
  test.skip(!hasImage && !process.env.KERNDESK_TEST_OMARCHY, "Omarchy image is optional");
  expect(hasImage).toBe(true);
  const root = await mkdtemp(join(tmpdir(), "kerndesk-managed-browser-"));
  const marker = "persisted-across-browser-contexts";

  async function runSession(body: (page: Page, disks: ManagedDisks) => Promise<void>) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const wisp = new SafeWispServer({ allowPrivateNetwork: false });
    await wisp.start();
    const disks = new ManagedDisks({ root, image });
    const server = createApp({ webRoot, localMode: true, config: null, disks, wisp }).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert(address && typeof address === "object");
      const page = await context.newPage();
      const status = page.getByRole("status");
      await page.goto(`http://127.0.0.1:${address.port}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.getByRole("button", { name: "Start desktop" }).click();
      await expect(status).toContainText("Desktop running locally · Cloudron storage", { timeout: 170_000 });
      await expect(page.locator("canvas")).toBeVisible();
      await body(page, disks);
      await page.getByRole("button", { name: "Shut down" }).click();
      await expect(status).toHaveText("Desktop shut down.", { timeout: 45_000 });
    } finally {
      await context.close().catch(() => {});
      await disks.close();
      await wisp.close();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    }
  }

  try {
    await runSession(async page => {
      await page.getByRole("button", { name: "Terminal", exact: true }).click();
      await page.getByRole("textbox", { name: "Terminal input" }).focus();
      await page.keyboard.type(`printf '%s\\n' ${marker} > ~/cloudron-proof && wc -l < ~/cloudron-proof`);
      await page.keyboard.press("Enter");
      await expect(page.locator(".xterm-rows")).toContainText("cloudron-proof");
      await expect.poll(() => page.locator(".xterm-rows").innerText()).toMatch(/(?:^|\n)1(?:\n|\s|$)/);
      await page.screenshot({ path: info.outputPath("omarchy-managed-1.png") });
    });

    await runSession(async (page, disks) => {
      await page.getByRole("button", { name: "Terminal", exact: true }).click();
      await page.getByRole("textbox", { name: "Terminal input" }).focus();
      await page.keyboard.type("cat ~/cloudron-proof");
      await page.keyboard.press("Enter");
      await expect(page.locator(".xterm-rows")).toContainText(marker);
      await disks.backup(join(root, "backup"));
      await access(join(root, "backup", "local", "omarchy.ext4"));
      await page.screenshot({ path: info.outputPath("omarchy-managed-2.png") });
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
