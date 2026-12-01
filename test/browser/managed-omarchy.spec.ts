import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createApp } from "../../src/server/app.js";
import { legacyImage, managedImage } from "../../src/server/desktop-runtime.js";
import { ManagedDisks, type ExecutionMode } from "../../src/server/managed-disks.js";
import { SafeWispServer } from "../../src/server/safe-wisp.js";

test("switches Omarchy from browser execution to hosted WebSocket execution with warm reconnect and shared Cloudron disk", async ({ browser }, info) => {
  const webRoot = resolve("dist/web");
  const preferredImage = join(webRoot, "distros", managedImage);
  const prebuilt = await access(preferredImage).then(() => true, () => false);
  const image = prebuilt ? preferredImage : join(webRoot, "distros", legacyImage);
  const hasImage = await access(image).then(() => true, () => false);
  test.skip(!hasImage && !process.env.KERNDESK_TEST_OMARCHY, "Omarchy image is optional");
  expect(hasImage).toBe(true);
  const root = await mkdtemp(join(tmpdir(), "kerndesk-cross-mode-"));
  const marker = "persisted-across-execution-modes";

  async function run(mode: ExecutionMode, body: (page: Page, disks: ManagedDisks, token: string, port: number) => Promise<void>) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const wisp = new SafeWispServer({ allowPrivateNetwork: false });
    await wisp.start();
    const disks = new ManagedDisks({ root, image, mode, memoryMiB: 1280, hostSlots: 1, wisp });
    const server = createApp({ webRoot, localMode: true, config: null, disks, wisp }).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert(address && typeof address === "object");
      const page = await context.newPage();
      const status = page.getByRole("status");
      await page.goto(`http://127.0.0.1:${address.port}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const leaseResponse = page.waitForResponse(response =>
        response.url().endsWith("/api/desktop/session") && response.request().method() === "POST");
      await page.getByRole("button", { name: "Start desktop" }).click();
      const { token } = (await (await leaseResponse).json()) as { token: string };
      await expect(status).toContainText(
        mode === "browser"
          ? "Desktop running locally · Cloudron storage"
          : "Desktop running on Cloudron · Cloudron storage",
        { timeout: 170_000 }
      );
      await expect(page.locator("canvas")).toBeVisible();
      await body(page, disks, token, address.port);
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
    await run("browser", async page => {
      await page.getByRole("button", { name: "Terminal", exact: true }).click();
      await page.getByRole("textbox", { name: "Terminal input" }).focus();
      await page.keyboard.type(`printf '%s\\n' ${marker} > ~/cross-mode-proof && wc -l < ~/cross-mode-proof`);
      await page.keyboard.press("Enter");
      await expect(page.locator(".xterm-rows")).toContainText("cross-mode-proof");
      await expect.poll(() => page.locator(".xterm-rows").innerText()).toMatch(/(?:^|\n)1(?:\n|\s|$)/);
    });

    await run("cloudron", async (page, disks, token) => {
      // Confirm WebSocket transport is active on HUD
      await expect(page.locator("#hud-transport")).toContainText("Cloudron WS");

      const read = await disks.withLease("local", token, async lease =>
        lease.hosted!.vm!.exec("cat", ["/home/user/cross-mode-proof"], { signal: AbortSignal.timeout(15_000) })
      );
      expect(read.stdout.trim()).toBe(marker);

      await expect
        .poll(async () =>
          (
            await disks.withLease("local", token, async lease =>
              lease.hosted!.vm!.exec("env", ["XDG_RUNTIME_DIR=/run/user/1000", "hyprctl", "-i", "0", "activewindow"], {
                signal: AbortSignal.timeout(15_000),
              })
            )
          ).stdout
        )
        .toContain("class: kerndesk-terminal");

      // Send keyboard input over WebSocket into hosted Foot terminal
      await page.locator("canvas").focus();
      await page.waitForTimeout(300);
      for (const ch of "touch hostedkeyboard") {
        await page.keyboard.press(ch === " " ? "Space" : ch, { delay: 90 });
        await page.waitForTimeout(140);
      }
      await page.keyboard.press("Enter", { delay: 90 });

      try {
        await expect
          .poll(
            async () =>
              (
                await disks.withLease("local", token, async lease =>
                  lease.hosted!.vm!.exec("test", ["-f", "/home/user/hostedkeyboard"], { signal: AbortSignal.timeout(15_000) })
                )
              ).exitCode,
            { timeout: 30_000 }
          )
          .toBe(0);
      } finally {
        await page.waitForTimeout(400);
        await page.screenshot({ path: info.outputPath("omarchy-hosted.png") });
      }

      // Test warm hosted session instant reconnect across browser reload
      await page.reload({ waitUntil: "domcontentloaded" });
      const reconnectBtn = page.getByRole("button", { name: "Reconnect instantly" });
      await expect(reconnectBtn).toBeVisible({ timeout: 10_000 });
      const tReconnect = Date.now();
      await reconnectBtn.click();
      await expect(page.getByRole("status")).toContainText("Desktop running on Cloudron · Cloudron storage", { timeout: 15_000 });
      await expect(page.locator("canvas")).toBeVisible();
      expect(Date.now() - tReconnect).toBeLessThan(12_000);

      await disks.backup(join(root, "backup"));
      await access(join(root, "backup", "local", "omarchy.ext4"));
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
