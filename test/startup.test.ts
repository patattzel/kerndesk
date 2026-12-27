import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootRuns } from "../src/web/boot-runs.js";
import { warmImage } from "../src/web/warm-image.js";

const session = readFileSync("scripts/kerndesk-user-session.sh", "utf8");
const functions = session.slice(session.indexOf("wait_for_compositor()"), session.indexOf('if [ "${COMPOSITOR}" = "hyprland" ]'));

test("Studio retries one early bus error, respects other exits and never loops", t => {
  const root = mkdtempSync(join(tmpdir(), "kd-start-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (first: number, next: number, hyprland = false, late = false) => {
    const child = spawnSync("bash", ["-euc", `
      ${functions}
      WAYLAND_PARENT=wayland-1
      SELKIES_PID=$$
      record_inner_wayland_display() { :; }
      sleep() { :; }
      df() { :; }
      Hyprland() { return 1; }
      labwc() {
        echo attempt
        if [ ! -f "$XDG_RUNTIME_DIR/first" ]; then
          touch "$XDG_RUNTIME_DIR/first"
          return ${first}
        fi
        return ${next}
      }
      rm -f "$XDG_RUNTIME_DIR/first"
      ${late ? 'wait_for_compositor() { wait "$DE_PID" || { SECONDS=$((SECONDS + 16)); return 135; }; }' : ""}
      ${hyprland ? "launch_hyprland" : "launch_labwc"}
    `], { env: { ...process.env, XDG_RUNTIME_DIR: root }, encoding: "utf8", timeout: 5000 });
    return [child.status, child.stdout.match(/attempt/g)?.length];
  };
  assert.deepEqual(run(135, 0), [0, 2]);
  assert.deepEqual(run(135, 0, true), [0, 2]);
  assert.deepEqual(run(135, 135), [135, 2]);
  assert.deepEqual(run(135, 0, false, true), [135, 1]);
  assert.deepEqual(run(1, 0), [1, 1]);
  assert.deepEqual(run(0, 0), [0, 1]);
});

test("Studio Chromium separates a quick guest window from saved profiles", () => {
  const wrapper = readFileSync("scripts/kerndesk-chromium.sh", "utf8");
  const run = (profile: string, args: string[]) => {
    const script = wrapper.slice(0, wrapper.indexOf("if [ -x /usr/bin/chromium")) +
      'printf "%s\\n" "${FLAGS[@]}" "$@"';
    const child = spawnSync("bash", ["-c", script, "chromium", ...args], {
      env: { ...process.env, XDG_RUNTIME_DIR: "/tmp/test user", KERNDESK_CHROMIUM_PROFILE: profile },
      encoding: "utf8",
    });
    assert.equal(child.status, 0);
    assert.doesNotMatch(child.stdout, /--disable-gpu-sandbox|--password-store|--disable-infobars/);
    return child.stdout.trim().split("\n");
  };
  assert.ok(run("", []).includes("--guest"));
  assert.ok(run("", []).includes("--user-data-dir=/tmp/test user/chromium-guest"));
  assert.ok(!run("persistent", []).includes("--guest"));
  assert.ok(!run("", ["--profile-directory=Default"]).includes("--guest"));
});

const image = "https://test.invalid/api/vm/images/" + "a".repeat(64) + "/omarchy.erofs";
test("only immutable common boot ranges are prefetched with bounded concurrency", async () => {
  const blocks = new Set<number>();
  let active = 0;
  let peak = 0;
  let total = 0;
  const seen: [string, RequestInit][] = [];
  const request: typeof fetch = async (url, options) => {
    seen.push([String(url), options!]);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return new Response(new Uint8Array(2), { status: 206, headers: { "content-length": "2" } });
  };
  const signal = new AbortController().signal;
  for (const path of ["disk-image?lease=private", "omarchy.erofs", "images/unknown/omarchy.erofs"]) {
    await warmImage("https://test.invalid/api/vm/" + path, signal, () => {}, request);
  }
  assert.equal(seen.length, 0);
  await warmImage(image, signal, n => { total = n; }, request);
  assert.equal(peak, 4);
  assert.equal(total, 2 * bootRuns.length);
  assert.equal(seen.length, bootRuns.length);
  for (const [url, options] of seen) {
    assert.equal(options.cache, "force-cache");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    const [a,b] = new Headers(options.headers).get("range")!.slice(6).split("-").map(Number);
    assert.equal(a % 262144, 0);
    assert.equal((b + 1) % 262144, 0);
    assert.ok(a > 0 && b >= a);
    assert.equal(a >> 22, b >> 22);
    assert.equal(url, image + "?kwb=" + (a >> 22));
    for (let i = a; i <= b; i += 262144) {
      assert.equal(blocks.has(i), false);
      blocks.add(i);
    }
  }
  assert.ok(blocks.size * 262144 < 410 * 1024 * 1024);
});

test("failed or cancelled speculative reads stop without breaking normal VM boot", async () => {
  let requests = 0;
  const abort = new AbortController();
  await warmImage(image, abort.signal, () => assert.fail(), async () => {
    requests++;
    throw Error("no network");
  });
  assert.ok(requests >= 4 && requests <= 7);
  const beforeAbort = requests;
  abort.abort();
  await warmImage(image, abort.signal, () => assert.fail(), async () => { throw Error(String(++requests)); });
  assert.equal(requests, beforeAbort);
});
