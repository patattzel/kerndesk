import { defineConfig } from "@playwright/test";

const port = 4180;
export default defineConfig({
  testDir: "./test/browser",
  timeout: 720_000,
  expect: { timeout: 20_000 },
  workers: 1,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    viewport: { width: 1150, height: 1000 },
    launchOptions: {
      executablePath: process.env.CHROMIUM_PATH,
      args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--enable-unsafe-webgpu"],
    },
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm start",
    env: { PORT: String(port), HOST: "127.0.0.1", KERNDESK_LOCAL: "1" },
    url: `http://127.0.0.1:${port}/health`,
  },
});
