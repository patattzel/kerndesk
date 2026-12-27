import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { createApp } from "../src/server/app.js";
import { ManagedDisks, diskFile } from "../src/server/managed-disks.js";
import { isBlockedIp } from "../src/server/safe-wisp.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "kerndesk-vm-"));
  const image = join(root, "omarchy.erofs");
  const data = join(root, "browser");
  const other = "a".repeat(64);
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(image, "guest");
  const file = (owner: string) => join(data, "accounts", owner, diskFile);
  for (const owner of ["local", other]) {
    await mkdir(join(data, "accounts", owner), { recursive: true });
    await writeFile(file(owner), Buffer.alloc(8192));
  }
  return { root, data, other, file, image };
}

test("browser disks fence concurrent writers and commit complete snapshots across restarts", async (t) => {
  const { data, file, image, other } = await fixture(t);
  const disks = new ManagedDisks({ root: data, image });
  t.after(() => disks.close());
  await assert.rejects(disks.start("../local"), { status: 403 });
  const { token } = await disks.start("local");
  await assert.rejects(disks.start("local"), { status: 409 });
  await disks.start(other);
  await assert.rejects(disks.beginSync(other, token), { status: 409 });
  const { syncId } = await disks.beginSync("local", token);
  const write = (offset: number) => disks.stageSyncChunk("local", token, syncId, offset, Buffer.alloc(4096, 3));
  await assert.rejects(write(1), { status: 416 });
  await assert.rejects(write(4608), { status: 416 });
  await write(4096);
  assert.equal((await readFile(file("local")))[4096], 0);
  await disks.commitSync("local", token, syncId);
  assert.equal((await readFile(file("local")))[4096], 3);
  assert.equal((await readFile(file(other)))[4096], 0);
  await assert.rejects(write(0), { status: 409 });
  const clear = await disks.beginSync("local", token);
  const zero = (length: number) =>
    disks.stageSyncChunk("local", token, clear.syncId, 4096, Buffer.of(0), length);
  await assert.rejects(zero(2 ** 32), { status: 416 });
  await zero(4096);
  await zero(4096);
  await disks.commitSync("local", token, clear.syncId);
  assert.equal((await readFile(file("local")))[4096], 0);
  const pending = await disks.beginSync("local", token);
  await disks.stageSyncChunk("local", token, pending.syncId, 0, Buffer.alloc(512, 4));
  await disks.stop("local", token);
  const next = await disks.start("local");
  assert.notEqual(next.token, token);
  assert.equal(disks.owns("local", token), false);
  await assert.rejects(disks.stop("local", token), { status: 409 });
  assert.equal((await readFile(file("local")))[0], 0);
  assert.equal((await readFile(file("local")))[4096], 0);
});

test("browser VM enforces session, origin, byte ranges, relay lease and outbound restrictions", async (t) => {
  const { root, image } = await fixture(t);
  const digest = "e".repeat(64);
  await writeFile(image + ".sha256", digest + "\n");
  const gateway = createApp({ dataDir: root, guestImage: image, authConfig: null, localMode: true });
  const server = http.createServer(gateway.app);
  server.on("upgrade", gateway.handleUpgrade);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    gateway.stopReaper();
    server.close();
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const api = origin + "/api/vm";
  const { token: bearer } = await gateway.tokens.createToken(
    { storageId: "local", displayName: "Test" },
    { name: "full", scope: "full" },
  );
  const versioned = "/images/" + digest + "/omarchy.erofs";
  for (const path of ["/status", "/omarchy.erofs", versioned, "/disk-image"]) {
    assert.equal((await fetch(api + path, { headers: { Authorization: "Bearer " + bearer } })).status, 401);
  }
  const img = await fetch(api + "/omarchy.erofs", { headers: { Range: "bytes=1-2" } });
  assert.equal(img.status, 206);
  assert.equal(await img.text(), "ue");
  assert.doesNotMatch(img.headers.get("cache-control")!, /immutable/);
  const base = await fetch(api + versioned + "?block=0", { headers: { Range: "bytes=1-2" } });
  assert.equal(base.status, 206);
  assert.equal(base.headers.get("etag"), '"' + digest + '"');
  assert.match(base.headers.get("cache-control")!, /private, .*immutable/);
  assert.equal(await base.text(), "ue");
  assert.equal((await fetch(api + versioned.replace(digest, "a".repeat(64)))).status, 404);
  const start = (value: string) => fetch(api + "/session", { method: "POST", headers: { origin: value } });
  assert.equal((await start("https://unrelated.invalid")).status, 403);
  const { token, imageId } = await (await start(origin)).json();
  assert.equal(imageId, digest);
  assert.equal((await start(origin)).status, 409);
  const disk = api + "/disk-image?lease=" + token;
  assert.equal((await fetch(disk)).status, 416);
  assert.equal((await fetch(disk, { headers: { Range: "bytes=8192-8193" } })).status, 416);
  const chunk = await fetch(disk, { headers: { Range: "bytes=512-1023" } });
  assert.match(chunk.headers.get("cache-control")!, /no-store/);
  assert.equal(chunk.headers.get("content-range"), "bytes 512-1023/8192");
  assert.equal((await chunk.arrayBuffer()).byteLength, 512);
  const relay = (lease: string, site: string) =>
    new WebSocket(api.replace("http:", "ws:") + "/wisp?lease=" + lease, { origin: site });
  for (const ws of [relay("bogus", origin), relay(token, "https://unrelated.invalid")]) {
    ws.on("error", () => {});
    const [, response] = await once(ws, "unexpected-response");
    assert.equal(response.statusCode, 403);
    response.resume();
  }
  const ws = relay(token, origin);
  t.after(() => ws.terminate());
  await once(ws, "message");
  for (const [protocol, port, host] of [
    [1, 443, "127.0.0.1"],
    [1, 22, "example.com"],
    [2, 53, "127.0.0.1"],
  ] as const) {
    const frame = Buffer.from([1, 1, 0, 0, 0, protocol, port & 255, port >> 8, ...Buffer.from(host)]);
    ws.send(frame);
    const [reply] = await once(ws, "message");
    assert.deepEqual([...reply], [4, 1, 0, 0, 0, 0x48]);
  }
  assert.equal(
    (await fetch(api + "/session", { method: "DELETE", headers: { origin, "X-KernDesk-Lease": token } }))
      .status,
    200,
  );
  assert.equal((await fetch(disk)).status, 409);
});

test("deny non-public, metadata, special-use and IPv4-embedded destinations", () => {
  for (const ip of [
    "0.0.0.0",
    "127.0.0.1",
    "169.254.169.254",
    "10.1.1.1",
    "172.20.0.1",
    "192.168.0.1",
    "100.64.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "64:ff9b::1",
    "2002:a00:1::1",
    "fc00::1",
    "fe80::1",
    "2001:db8::1",
    "invalid",
  ]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ["1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isBlockedIp(ip), false, ip);
});
