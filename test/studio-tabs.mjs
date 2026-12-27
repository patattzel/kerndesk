// Real pages and Web Locks with a disposable Studio gateway. Run after npm run build.
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { chromium } from "playwright-core";

const app = express();
let displays = 0;
let loads = 0;
let disconnect = false;
let revision = 1;
const mutations = [];
app.use((req, _res, next) => {
  if (req.method !== "GET") mutations.push(req.path);
  next();
});
app.get("/api/session", (_req, res) => res.json({ storageId: "local", name: "Test" }));
app.get("/api/runtime", (_req, res) => res.json({ defaultTheme: "tokyo-night" }));
app.get("/api/vm/status", (_req, res) => res.json({ available: true }));
app.get("/api/desktop/themes", (_req, res) => res.json({ themes: [] }));
app.get("/api/desktop/status", (_req, res) => res.json({
  state: "running", activeCompositor: "labwc", activeDisplays: displays, startedAt: String(revision),
}));
app.get("/desktop/", (_req, res) => {
  loads++;
  res.set("Cache-Control", "no-store").send(disconnect
    ? "Connection Terminated: a new primary client connected connection killed"
    : "<main>Stream " + loads + "</main>");
});
app.use(express.static("dist/web"));
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port + "/?desktop=studio";
const browser = await chromium.launch({ channel: "chrome" });
try {
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const first = await context.newPage();
  const second = await context.newPage();
  const stream = (tab, n) => tab.frameLocator("#desktop-frame").getByText("Stream " + n).waitFor();
  const take = tab => tab.getByRole("button", { name: "Use Studio here" });
  await first.goto(url);
  await stream(first, 1);
  await second.goto(url);
  await take(second).waitFor();
  assert.equal(loads, 1);
  await take(second).click();
  await stream(second, 2);
  await take(first).waitFor();
  await first.bringToFront();
  assert.ok(await first.locator("#desktop-frame").isHidden());
  await take(first).click();
  await stream(first, 3);
  await take(second).waitFor();
  revision++;
  await second.bringToFront();
  await first.bringToFront();
  await stream(first, 4);
  assert.ok(await take(second).isVisible(), "the inactive tab must not reconnect on restart");
  const reconnect = async () => {
    await first.locator("#session-btn").click();
    await first.getByRole("button", { name: "Reconnect display" }).click();
  };
  await reconnect();
  await stream(first, 5);
  disconnect = true;
  await reconnect();
  await first.getByText("Studio display disconnected").waitFor();
  disconnect = false;
  await take(first).click();
  await stream(first, 7);
  await first.close();
  displays = 1;
  await second.reload();
  await take(second).waitFor();
  assert.equal(loads, 7, "an existing external stream must not be replaced on load");
  await take(second).click();
  await stream(second, 8);
  assert.deepEqual(mutations, []);
  console.log("Passed Studio tab arbitration, handoff, restart, external client and reconnect.");
} finally {
  await browser.close();
  server.close();
}
