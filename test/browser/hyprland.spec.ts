import { expect, test } from "@playwright/test";

test("runs a Hyprland Wayland terminal with browser pointer and keyboard input", async ({ page }, info) => {
  await page.goto("/");
  const profile = page.getByLabel("Desktop", { exact: true });
  const start = page.getByRole("button", { name: "Start desktop" });
  const stop = page.getByRole("button", { name: "Shut down" });
  const status = page.getByRole("status");
  const canvas = page.locator("canvas");
  const terminal = page.locator(".xterm-rows");
  const shell = page.getByRole("textbox", { name: "Terminal input" });

  const bootHyprland = async (timeout: number) => {
    await profile.selectOption("hyprland");
    await start.click();
    await expect(profile).toBeDisabled();
    await expect(status).toContainText("Desktop running locally", { timeout });
    await expect(canvas).toBeVisible();
  };

  await bootHyprland(480_000);
  await page.getByRole("button", { name: "Check graphics" }).click();
  await expect(terminal).toContainText("Virtual-1");
  await expect(terminal).toContainText("xdg_wm_base");
  await expect(terminal).toContainText("kwinput-keyboard");

  const run = async (command: string) => {
    await shell.focus();
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
  };
  const checkFile = async () => {
    await run("test -f ~/hyprlandkeyboardproof && printf 'HYPRLAND_%s\\n' FILE_OK");
    await expect(terminal).toContainText("HYPRLAND_FILE_OK");
  };

  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("The Hyprland display has no bounds.");
  await canvas.click({ position: { x: bounds.width * 0.16, y: bounds.height * 0.26 } });
  await run(`for attempt in $(seq 1 20); do pos=$(XDG_RUNTIME_DIR=/run/user/$(id -u) hyprctl -i 0 cursorpos); [ "$pos" = "512, 320" ] || break; sleep .1; done; printf 'POINTER_%s\\n' "$pos"`);
  const coordinates = /POINTER_(\d+),\s*(\d+)/;
  await expect(terminal).toContainText(coordinates);
  const pointer = (await terminal.textContent())?.match(coordinates);
  expect(Number(pointer?.[1])).toBeCloseTo(164, -1);
  expect(Number(pointer?.[2])).toBeCloseTo(166, -1);

  await canvas.focus();
  // Pace physical key events while the guest compositor is running on SwiftShader.
  await page.keyboard.type("touch hyprlandkeyboardproof", { delay: 100 });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Escape");
  await expect(page.getByRole("button", { name: "Terminal" })).toBeFocused();
  await checkFile();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: info.outputPath("hyprland.png") });

  await stop.click();
  await expect(status).toHaveText("Desktop shut down.", { timeout: 75_000 });
  await page.reload();
  await bootHyprland(120_000);
  await checkFile();
  await stop.click();
  await expect(status).toHaveText("Desktop shut down.", { timeout: 75_000 });
});
