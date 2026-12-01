import { expect, test } from "@playwright/test";

test("boots the official Omarchy packages into a persistent Wayland desktop", async ({ page, request }, info) => {
  const fullImage = await request.head("/distros/omarchy-4.5.0-3-desktop.erofs");
  const image = fullImage.ok() ? fullImage : await request.head("/distros/omarchy-4.5.0-3.erofs");
  test.skip(image.status() === 404 && !process.env.KERNDESK_TEST_OMARCHY, "Omarchy image is optional");
  expect(image.ok(), "Build the Omarchy image before running this test").toBe(true);
  await page.goto("/");
  const profile = page.getByLabel("Desktop", { exact: true });
  const start = page.getByRole("button", { name: "Start desktop" });
  const stop = page.getByRole("button", { name: "Shut down" });
  const status = page.getByRole("status");
  const canvas = page.locator("canvas");
  const terminal = page.locator(".xterm-rows");
  const shell = page.getByRole("textbox", { name: "Terminal input" });

  const boot = async () => {
    await profile.selectOption("omarchy");
    await start.click();
    await expect.poll(async () => !await start.isDisabled() ||
      (await status.textContent())?.includes("Desktop running locally"), { timeout: 180_000 }).toBe(true);
    expect(await status.textContent(), await terminal.innerText()).toContain("Desktop running locally");
    await expect(canvas).toBeVisible();
    await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => {
      const { width, height } = element;
      const pixels = element.getContext("2d")!.getImageData(0, 0, width, height).data;
      let visibleSamples = 0;
      for (let y = 16; y < height; y += 32) {
        for (let x = 16; x < width; x += 32) {
          const i = (y * width + x) * 4;
          if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 20) visibleSamples++;
        }
      }
      return visibleSamples;
    }), { timeout: 30_000 }).toBeGreaterThan(20);
  };

  const run = async (command: string) => {
    await shell.focus();
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
  };

  await boot();
  await page.getByRole("button", { name: "Check graphics" }).click();
  await expect(terminal).toContainText("OpenGL ES profile renderer: virgl");
  await expect(terminal).toContainText("Virtual-1");
  await expect(terminal).toContainText("xdg_wm_base");
  await expect(terminal).toContainText("kwinput-keyboard");
  await run("pacman --config /dev/null -Q omarchy");
  await expect(terminal).toContainText("omarchy 4.5.0-3");
  await run("printf 'DISTRO_%s\\n' \"$(. /etc/os-release; echo \"$ID\")\"");
  await expect(terminal).toContainText("DISTRO_archarm");
  if (fullImage.ok()) {
    await run("pacman --config /dev/null -Q nautilus omarchy-chromium-bin libreoffice-fresh neovim fuzzel");
    await expect(terminal).toContainText(/nautilus [0-9]/);
    await expect(terminal).toContainText(/libreoffice-fresh [0-9]/);
    await run("XDG_RUNTIME_DIR=/run/user/1000 hyprctl -i 0 layers | grep 'namespace: wallpaper'");
    await expect(terminal).toContainText(/Layer .*namespace: wallpaper/);
    await canvas.focus();
    await page.keyboard.down("Meta");
    await page.waitForTimeout(150);
    await page.keyboard.press("Space");
    await page.keyboard.up("Meta");
    await page.keyboard.press("Control+Escape");
    await run(`for attempt in $(seq 1 30); do XDG_RUNTIME_DIR=/run/user/$(id -u) hyprctl -i 0 layers | grep -E 'namespace: (launcher|fuzzel)(,|$)' && break; sleep .5; done`);
    await expect(terminal).toContainText(/Layer .*namespace: (launcher|fuzzel),/);
    const toggle = page.getByRole("button", { name: "Terminal", exact: true });
    await toggle.click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath("omarchy-apps.png") });
    await toggle.click();
    await run("pkill -x fuzzel");
  }

  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("The Omarchy display has no bounds");
  await canvas.click({ position: { x: bounds.width * 0.4, y: bounds.height * 0.38 } });
  await run(`for attempt in $(seq 1 20); do pos=$(XDG_RUNTIME_DIR=/run/user/$(id -u) hyprctl -i 0 cursorpos); [ "$pos" = "512, 320" ] || break; sleep .1; done; printf 'POINTER_%s\\n' "$pos"`);
  const coordinates = /POINTER_(\d+),\s*(\d+)/;
  await expect(terminal).toContainText(coordinates);
  const pointer = (await terminal.textContent())?.match(coordinates);
  expect(Math.abs(Number(pointer?.[1]) - 410)).toBeLessThan(24);
  expect(Math.abs(Number(pointer?.[2]) - 243)).toBeLessThan(24);

  await canvas.focus();
  // Send each down/up pair together, then give the guest time to process it.
  for (const key of "touch omarchykeyboardproof") {
    await page.keyboard.press(key === " " ? "Space" : key);
    await page.waitForTimeout(80);
  }
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Escape");
  const checkFile = async () => {
    await run("test -f ~/omarchykeyboardproof && printf 'OMARCHY_%s\\n' FILE_OK");
    await expect(terminal).toContainText("OMARCHY_FILE_OK");
  };
  await checkFile();
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: info.outputPath("omarchy.png") });

  await stop.click();
  await expect(status).toHaveText("Desktop shut down.", { timeout: 40_000 });
  await page.reload();
  await boot();
  await checkFile();
  await stop.click();
  await expect(status).toHaveText("Desktop shut down.", { timeout: 40_000 });
});
