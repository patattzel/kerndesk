import { expect, test } from "@playwright/test";

test("presents local VirtIO-GPU frames and persists files created with guest input", async ({ page, context }, info) => {
  await page.goto("/");
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  const start = page.getByRole("button", { name: "Start desktop" });
  const stop = page.getByRole("button", { name: "Shut down" });
  const canvas = page.locator("canvas");
  const status = page.getByRole("status");
  const terminal = page.locator(".xterm-rows");

  await start.click();
  await expect(status).toContainText("Desktop running locally", { timeout: 480_000 });
  await expect(canvas).toBeVisible();
  await expect.poll(() => canvas.evaluate(element => {
    const ctx = (element as HTMLCanvasElement).getContext("2d")!;
    const windowPixel = ctx.getImageData(100, 110, 1, 1).data.join(",");
    const backgroundPixel = ctx.getImageData(900, 500, 1, 1).data.join(",");
    return windowPixel !== backgroundPixel && backgroundPixel !== "0,0,0,255";
  })).toBe(true);
  await page.screenshot({ path: info.outputPath("desktop.png") });

  const other = await context.newPage();
  await other.goto("/");
  await other.getByRole("button", { name: "Start desktop" }).click();
  await expect(other.getByRole("status")).toContainText("already open in another tab");
  await other.close();

  await page.getByRole("button", { name: "Check graphics" }).click();
  await expect(terminal).toContainText("renderD128");
  await expect(terminal).toContainText(/OpenGL ES profile renderer: virgl/i);
  await expect(terminal).toContainText(/OpenGL renderer string: virgl/i);
  await expect(terminal).toContainText(/glamor X acceleration enabled/i);

  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("No guest display bounds.");
  await canvas.click({ position: { x: bounds.width * 140 / 1024, y: bounds.height * 120 / 640 } });
  await page.keyboard.type("touch kerndeskproof");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Escape");
  await expect(page.getByRole("button", { name: "Terminal" })).toBeFocused();

  const shell = page.locator("textarea.xterm-helper-textarea");
  const verifyGuestWrite = async () => {
    await shell.focus();
    await page.keyboard.type("test -f ~/kerndeskproof && printf 'GUEST_%s\\n' FILE_OK");
    await page.keyboard.press("Enter");
    await expect(terminal).toContainText("GUEST_FILE_OK");
  };
  await verifyGuestWrite();

  await stop.click();
  await expect(status).toHaveText("Desktop shut down.");
  await page.reload();
  await start.click();
  await expect(status).toContainText("Desktop running locally", { timeout: 90_000 });
  await verifyGuestWrite();
  await stop.click();
  await expect(status).toHaveText("Desktop shut down.");
});
