import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hkdfSync } from "node:crypto";
import { WebSocket } from "ws";
import { SignJWT } from "jose";
import { createApp } from "../src/server/app.js";
import { cloudronConfig } from "../src/server/auth.js";
import { sanitizeUploadFilename } from "../src/server/desktop-runtime.js";
import { hashTileU32, packDirtyTiles } from "../src/server/desktop-ws.js";
import { mirrorUrl } from "../src/server/mirror.js";
import { ManagedDisks } from "../src/server/managed-disks.js";
import { restoreBackup } from "../src/server/cloudron-backup.js";
import { isBlockedIp, SafeWispServer } from "../src/server/safe-wisp.js";

test("mirror resolves Debian's encoded package versions", () => {
  assert.equal(mirrorUrl("/pool/main/libx/libfoo_1%2bdeb13u1_arm64.deb")?.href,
    "https://deb.debian.org/debian/pool/main/libx/libfoo_1+deb13u1_arm64.deb");
  assert.equal(mirrorUrl("/dists/trixie/InRelease")?.pathname, "/debian/dists/trixie/InRelease");
});

test("mirror accepts only paths inside the Debian distribution and package directories", () => {
  for (const path of ["//other.example", "/pool/../other", "/pool/%2e%2e/x", "/pool/a%2fb", "/pool/a%5cb",
    "/pool/a%3fb", "/pool/%zz", "/pool/", "/other/pool/a", "/pool/a%00b"]) {
    assert.equal(mirrorUrl(path), null, path);
  }
});

const cloudron = {
  CLOUDRON_APP_ORIGIN: "https://desk.example",
  CLOUDRON_OIDC_ISSUER: "https://login.example/openid",
  CLOUDRON_OIDC_CLIENT_ID: "kerndesk",
  CLOUDRON_OIDC_CLIENT_SECRET: "integration-test-secret",
};

test("production refuses missing and partial OIDC configuration", () => {
  assert.throws(() => createApp({ webRoot: ".", config: null, localMode: false }), /Cloudron OIDC/);
  assert.throws(() => cloudronConfig({ CLOUDRON_APP_ORIGIN: cloudron.CLOUDRON_APP_ORIGIN }), /incomplete/);
  assert.throws(() => cloudronConfig({ ...cloudron, CLOUDRON_APP_ORIGIN: "http://desk.example" }), /HTTPS/);
  assert.equal(cloudronConfig(cloudron)?.origin.origin, cloudron.CLOUDRON_APP_ORIGIN);
});

test("app serves isolated health and range assets and gates protected routes with SSO", async () => {
  const webRoot = await mkdtemp(join(tmpdir(), "kerndesk-test-"));
  await mkdir(join(webRoot, "distros"));
  await writeFile(join(webRoot, "distros", "fixture.erofs"), "0123456789");
  try {
    for (const config of [null, cloudronConfig(cloudron)]) {
      const server = createApp({ webRoot, config, localMode: !config }).listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const address = server.address();
        assert(address && typeof address === "object");
        const get = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${address.port}${path}`, init);
        const health = await get("/health");
        assert.equal(health.status, 200);
        assert.equal(health.headers.get("cross-origin-embedder-policy"), "require-corp");
        assert.equal(health.headers.get("cross-origin-opener-policy"), "same-origin");
        const profile = await get("/api/session", { headers: { Cookie: "__Host-kerndesk-session=unverified" } });
        assert.equal(profile.headers.get("cache-control"), "no-store");
        assert.equal(profile.status, config ? 401 : 200);
        const image = await get("/distros/fixture.erofs", { headers: { Range: "bytes=2-4" } });
        assert.equal(image.status, config ? 401 : 206);
        if (!config) {
          assert.equal(image.headers.get("content-range"), "bytes 2-4/10");
          assert.match(image.headers.get("cache-control") ?? "", /^private/);
          assert.equal(await image.text(), "234");
          assert.equal((await profile.json()).storageId, "local");
        } else {
          assert.equal((await get("/packages/debian/dists/trixie/InRelease")).status, 401);
          assert.equal((await get("/auth/callback?code=mock&state=mock")).status, 400);
          assert.equal((await get("/auth/logout", { method: "POST" })).status, 403);
          const logout = await get("/auth/logout", { method: "POST", redirect: "manual", headers: { Origin: config.origin.origin } });
          assert.equal(logout.status, 303);
          assert.match(logout.headers.get("set-cookie") ?? "", /__Host-kerndesk-session=;/);
        }
      } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    }
  } finally {
    await rm(webRoot, { recursive: true, force: true });
  }
});

test("OIDC callback verifies state, PKCE, nonce and the provider's signed token", async context => {
  const { createHash } = await import("node:crypto");
  const { generateKeyPair, exportJWK, SignJWT } = await import("jose");
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "test-key", alg: "RS256", use: "sig" };
  const provider = cloudron.CLOUDRON_OIDC_ISSUER;
  const clientId = cloudron.CLOUDRON_OIDC_CLIENT_ID;
  const realFetch = globalThis.fetch;
  let nonce: string | null;
  let challenge: string | null;
  let tokenCalls = 0;

  context.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== new URL(provider).origin) return realFetch(input, init);
    switch (url.pathname) {
      case "/openid/.well-known/openid-configuration":
        return Response.json({
          issuer: provider, authorization_endpoint: provider + "/authorize", token_endpoint: provider + "/token",
          jwks_uri: provider + "/jwks", response_types_supported: ["code"], subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
      case "/openid/jwks":
        return Response.json({ keys: [jwk] });
      case "/openid/token": {
        tokenCalls++;
        assert(init?.body instanceof URLSearchParams);
        const verifier = init.body.get("code_verifier");
        assert(verifier);
        assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
        assert.equal(init.body.get("redirect_uri"), cloudron.CLOUDRON_APP_ORIGIN + "/auth/callback");
        const code = init.body.get("code");
        const jwt = await new SignJWT({
          nonce: code === "wrong-nonce" ? "incorrect" : nonce,
          preferred_username: "desk-user",
        }).setProtectedHeader({ alg: "RS256", kid: "test-key" }).setIssuer(provider)
          .setAudience(clientId).setSubject(code === "other-user" ? "different-subject" : "stable-subject").setIssuedAt().setExpirationTime("5m").sign(privateKey);
        const [header, payload, signature] = jwt.split(".");
        const invalid = `${header}.${payload}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
        return Response.json({
          id_token: code === "bad-signature" ? invalid : jwt, access_token: "provider-access", token_type: "Bearer",
        });
      }
      default:
        throw new Error(`Unexpected OIDC URL: ${url.href}`);
    }
  });

  const root = await mkdtemp(join(tmpdir(), "kerndesk-managed-test-"));
  const image = join(root, "omarchy.erofs");
  await writeFile(image, "Test lower image");
  const managed = new ManagedDisks({ root: join(root, "live"), image, mode: "browser", memoryMiB: 1024, hostSlots: 1 });
  const server = createApp({ webRoot: ".", config: cloudronConfig(cloudron), localMode: false, disks: managed }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address === "object");
    const get = (path: string, cookie?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, {
      redirect: "manual", headers: cookie ? { Cookie: cookie } : {},
    });
    async function login() {
      const response = await get("/auth/login");
      assert.equal(response.status, 302);
      const destination = new URL(response.headers.get("location")!);
      assert.equal(destination.origin, new URL(provider).origin);
      assert.equal(destination.searchParams.get("code_challenge_method"), "S256");
      nonce = destination.searchParams.get("nonce");
      challenge = destination.searchParams.get("code_challenge");
      const state = destination.searchParams.get("state");
      assert(nonce && challenge && state);
      const header = response.headers.get("set-cookie")!;
      assert.match(header, /HttpOnly; Secure; SameSite=Lax/);
      return { cookie: header.split(";")[0], state };
    }
    let auth = await login();
    assert.equal((await get("/auth/callback?code=valid&state=wrong", auth.cookie)).status, 401);
    assert.equal(tokenCalls, 0);
    for (const code of ["wrong-nonce", "bad-signature"]) {
      auth = await login();
      const denied = await get(`/auth/callback?code=${code}&state=${auth.state}`, auth.cookie);
      assert.equal(denied.status, 401, code);
      assert(!denied.headers.getSetCookie().some(value => value.startsWith("__Host-kerndesk-session=")));
    }
    auth = await login();
    const result = await get(`/auth/callback?code=valid&state=${auth.state}`, auth.cookie);
    assert.equal(result.status, 302);
    const session = result.headers.getSetCookie().find(value => value.startsWith("__Host-kerndesk-session="));
    assert(session);
    const user = await get("/api/session", session.split(";")[0]).then(response => response.json());
    assert.deepEqual(user, {
      name: "desk-user", sso: true,
      storageId: createHash("sha256").update(JSON.stringify([provider, "stable-subject"])).digest("hex"),
    });
    const secondLogin = await login();
    const secondCallback = await get(`/auth/callback?code=other-user&state=${secondLogin.state}`, secondLogin.cookie);
    const secondSession = secondCallback.headers.getSetCookie().find(value => value.startsWith("__Host-kerndesk-session="));
    assert(secondSession);
    const second = await get("/api/session", secondSession.split(";")[0]).then(response => response.json());
    assert.notEqual(user.storageId, second.storageId);

    const requests = (cookie?: string) => (path: string, method = "GET", lease?: string, body?: Uint8Array) => {
      const headers = new Headers({ Origin: cloudron.CLOUDRON_APP_ORIGIN });
      if (cookie) headers.set("Cookie", cookie);
      if (lease) headers.set("X-KernDesk-Lease", lease);
      if (body) headers.set("Content-Type", "application/octet-stream");
      return fetch(`http://127.0.0.1:${address.port}/api/desktop${path}`, {
        method, headers, body: body && Uint8Array.from(body),
      });
    };
    const first = requests(session.split(";")[0]);
    const other = requests(secondSession.split(";")[0]);
    assert.equal((await requests()("/session", "POST")).status, 401);
    const opened = await first("/session", "POST");
    assert.equal(opened.status, 201);
    const { token, size } = await opened.json() as { token: string; size: number };
    const tail = `/disk?offset=${size - 512}&length=512`;
    assert.equal((await first("/session", "POST")).status, 409);
    assert.equal((await other(tail, "GET", token)).status, 409);
    const otherOpened = await other("/session", "POST");
    assert.equal(otherOpened.status, 201);
    const otherToken = (await otherOpened.json()).token;
    assert.equal((await first(tail, "GET", otherToken)).status, 409);
    assert.equal((await first("/disk?offset=1&length=512", "GET", token)).status, 416);
    assert.equal((await first(tail, "PUT", token, Buffer.from([1]))).status, 400);
    const bytes = Buffer.alloc(512, 0x52);
    assert.equal((await first(tail, "PUT", token, bytes)).status, 204);
    assert.equal((await first("/flush", "POST", token)).status, 204);
    assert.deepEqual(Buffer.from(await (await first(tail, "GET", token)).arrayBuffer()), bytes);
    assert.notDeepEqual(Buffer.from(await (await other(tail, "GET", otherToken)).arrayBuffer()), bytes);
    const backup = join(root, "backup");
    await managed.backup(backup);
    assert.equal((await first(tail, "PUT", token, Buffer.alloc(512))).status, 204);
    assert.equal((await first("/session", "DELETE", token)).status, 200);
    assert.equal((await other("/session", "DELETE", otherToken)).status, 200);
    await restoreBackup(join(root, "live"), backup);
    const restored = (await (await first("/session", "POST")).json()).token;
    assert.deepEqual(Buffer.from(await (await first(tail, "GET", restored)).arrayBuffer()), bytes);
    assert.equal((await first(tail, "GET", token)).status, 409);
    const statusRes = await first("/status", "GET");
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json() as { active: boolean; mode: string };
    assert.equal(statusJson.active, true);
    assert.equal(statusJson.mode, "browser");
    assert.equal((await first("/session", "DELETE", restored)).status, 200);
  } finally {
    await managed.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("SafeWispServer blocks private, loopback, metadata, NAT64, Teredo, documentation, and Cloudron IP ranges", () => {
  for (const blocked of [
    "0.0.0.0",
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.10",
    "172.18.0.1",
    "192.168.1.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "64:ff9b::10.0.0.1",
    "2002:7f00:0001::1",
    "2001:0000:4136:e378::1",
    "2001:db8::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
  ]) {
    assert.equal(isBlockedIp(blocked), true, `expected ${blocked} to be blocked`);
  }
  for (const allowed of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) {
    assert.equal(isBlockedIp(allowed), false, `expected ${allowed} to be allowed`);
  }
});

test("WebSocket Wisp relay enforces Origin, session auth, Wisp handshake, and SMTP port 25 block", async () => {
  const wisp = new SafeWispServer({ allowPrivateNetwork: false });
  await wisp.start();
  const webRoot = await mkdtemp(join(tmpdir(), "kerndesk-ws-test-"));
  const server = createApp({ webRoot, config: null, localMode: true, wisp }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address === "object");
    const runtime = await fetch(`http://127.0.0.1:${address.port}/api/runtime`).then(r => r.json()) as { wisp: boolean };
    assert.equal(runtime.wisp, true);

    // Wrong origin must be rejected with 403
    const badOrigin = new WebSocket(`ws://127.0.0.1:${address.port}/ws/desktop/wisp`, {
      headers: { Origin: "https://evil.example" },
    });
    const [, badRes] = await once(badOrigin, "unexpected-response");
    assert.equal((badRes as { statusCode: number }).statusCode, 403);

    // Matching origin connects and receives Wisp v1 initial CONTINUE packet (type 0x03, stream 0)
    const goodWs = new WebSocket(`ws://127.0.0.1:${address.port}/ws/desktop/wisp`, {
      headers: { Origin: `http://127.0.0.1:${address.port}` },
    });
    const [firstMsg] = await once(goodWs, "message") as [Buffer];
    assert.equal(firstMsg[0], 0x03);
    assert.equal(firstMsg.readUInt32LE(1), 0);

    // Outbound TCP to port 25 (SMTP) must be rejected with CLOSE_REASON_BLOCKED (0x48)
    const hostBytes = Buffer.from("1.1.1.1", "utf8");
    const connectPkt = Buffer.alloc(5 + 3 + hostBytes.length);
    connectPkt[0] = 0x01; // PACKET_CONNECT
    connectPkt.writeUInt32LE(7, 1); // streamId = 7
    connectPkt[5] = 0x01; // TCP
    connectPkt.writeUInt16LE(25, 6); // port 25
    hostBytes.copy(connectPkt, 8);
    goodWs.send(connectPkt);
    const [closeMsg] = await once(goodWs, "message") as [Buffer];
    assert.equal(closeMsg[0], 0x04); // PACKET_CLOSE
    assert.equal(closeMsg.readUInt32LE(1), 7);
    assert.equal(closeMsg[5], 0x48); // CLOSE_REASON_BLOCKED
    goodWs.close();
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await wisp.close();
    await rm(webRoot, { recursive: true, force: true });
  }
});

test("browser disk-image enforces strict lease token and atomic staged sync commits cleanly", async () => {
  const root = await mkdtemp(join(tmpdir(), "kerndesk-range-test-"));
  const image = join(root, "omarchy.erofs");
  await writeFile(image, "stub-image");
  const disks = new ManagedDisks({ root, image, mode: "browser", memoryMiB: 1024, hostSlots: 1 });
  const server = createApp({ webRoot: root, config: null, localMode: true, disks }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;

    // No active lease -> 409
    const noLease = await fetch(`${base}/api/desktop/disk-image`, { headers: { Range: "bytes=0-4095" } });
    assert.equal(noLease.status, 409);

    // Acquire browser lease
    const openRes = await fetch(`${base}/api/desktop/session`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(openRes.status, 201);
    const { token, size, etag } = (await openRes.json()) as { token: string; size: number; etag: string };
    assert(size > 4096);
    assert.match(etag, /^"kd-/);

    // Missing or wrong lease token on /disk-image must be rejected with 409
    assert.equal((await fetch(`${base}/api/desktop/disk-image`, { headers: { Range: "bytes=0-4095" } })).status, 409);
    assert.equal(
      (await fetch(`${base}/api/desktop/disk-image?lease=wrong-token`, { headers: { Range: "bytes=0-4095" } })).status,
      409
    );

    // Stage a chunk via atomic sync, then abort: disk must remain untouched
    const abortedBegin = await fetch(`${base}/api/desktop/sync/begin`, {
      method: "POST",
      headers: { Origin: base, "X-KernDesk-Lease": token },
    });
    assert.equal(abortedBegin.status, 201);
    const { syncId: abortedId } = (await abortedBegin.json()) as { syncId: string };
    const scratch = new Uint8Array(4096);
    scratch.set(new TextEncoder().encode("ABORTED_SHOULD_NOT_WRITE"), 0);
    assert.equal(
      (
        await fetch(`${base}/api/desktop/sync/${abortedId}?offset=0&length=4096`, {
          method: "PUT",
          headers: { Origin: base, "X-KernDesk-Lease": token, "Content-Type": "application/octet-stream" },
          body: scratch,
        })
      ).status,
      204
    );
    assert.equal(
      (
        await fetch(`${base}/api/desktop/sync/${abortedId}`, {
          method: "DELETE",
          headers: { Origin: base, "X-KernDesk-Lease": token },
        })
      ).status,
      204
    );
    const preCommitBytes = new Uint8Array(
      await (
        await fetch(`${base}/api/desktop/disk-image?lease=${encodeURIComponent(token)}`, {
          headers: { Range: "bytes=0-4095" },
        })
      ).arrayBuffer()
    );
    assert.notEqual(new TextDecoder().decode(preCommitBytes.subarray(0, 24)), "ABORTED_SHOULD_NOT_WRITE");

    // Stage and commit marker block atomically
    const beginRes = await fetch(`${base}/api/desktop/sync/begin`, {
      method: "POST",
      headers: { Origin: base, "X-KernDesk-Lease": token },
    });
    assert.equal(beginRes.status, 201);
    const { syncId } = (await beginRes.json()) as { syncId: string };
    const block = new Uint8Array(4096);
    block.set(new TextEncoder().encode("KERNDESK_ATOMIC"), 0);
    assert.equal(
      (
        await fetch(`${base}/api/desktop/sync/${syncId}?offset=0&length=4096`, {
          method: "PUT",
          headers: { Origin: base, "X-KernDesk-Lease": token, "Content-Type": "application/octet-stream" },
          body: block,
        })
      ).status,
      204
    );
    const commitRes = await fetch(`${base}/api/desktop/sync/${syncId}/commit`, {
      method: "POST",
      headers: { Origin: base, "X-KernDesk-Lease": token },
    });
    assert.equal(commitRes.status, 200);
    const commitBody = (await commitRes.json()) as { extents: number; bytes: number; generation: number };
    assert.equal(commitBody.extents, 1);
    assert.equal(commitBody.bytes, 4096);
    assert.equal(commitBody.generation, 1);

    // Read committed marker back via lease-scoped HTTP 206 Range
    const rangeRes = await fetch(`${base}/api/desktop/disk-image?lease=${encodeURIComponent(token)}`, {
      headers: { Range: "bytes=0-4095" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-4095/${size}`);
    assert.equal(rangeRes.headers.get("etag"), etag);
    const got = new Uint8Array(await rangeRes.arrayBuffer());
    assert.equal(got.length, 4096);
    assert.equal(new TextDecoder().decode(got.subarray(0, 15)), "KERNDESK_ATOMIC");

    // Out-of-bounds range -> 416
    const oob = await fetch(`${base}/api/desktop/disk-image?lease=${encodeURIComponent(token)}`, {
      headers: { Range: `bytes=${size}-${size + 10}` },
    });
    assert.equal(oob.status, 416);

    // Release lease -> subsequent disk-image read fails with 409
    const closeRes = await fetch(`${base}/api/desktop/session`, {
      method: "DELETE",
      headers: { Origin: base, "X-KernDesk-Lease": token },
    });
    assert.equal(closeRes.status, 200);
    const afterClose = await fetch(`${base}/api/desktop/disk-image?lease=${encodeURIComponent(token)}`, {
      headers: { Range: "bytes=0-4095" },
    });
    assert.equal(afterClose.status, 409);
  } finally {
    await disks.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("dirty-tile FNV-1a hashing detects pixel changes and packs exact tile rectangles", () => {
  const width = 128;
  const height = 128;
  const rgba = Buffer.alloc(width * height * 4, 0x11);
  const pixels = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
  const h0Before = hashTileU32(pixels, width, 0, 0, 64, 64);
  const h1Before = hashTileU32(pixels, width, 64, 0, 64, 64);

  // Mutate a single pixel in tile (64, 0)
  const targetOffset = (5 * width + 70) * 4;
  rgba[targetOffset] = 0xaa;
  rgba[targetOffset + 1] = 0xbb;
  rgba[targetOffset + 2] = 0xcc;
  rgba[targetOffset + 3] = 0xff;

  assert.equal(hashTileU32(pixels, width, 0, 0, 64, 64), h0Before);
  assert.notEqual(hashTileU32(pixels, width, 64, 0, 64, 64), h1Before);

  const packed = packDirtyTiles(rgba, width, [{ x: 64, y: 0, w: 64, h: 64 }]);
  assert.equal(packed.length, 8 + 64 * 64 * 4);
  assert.equal(packed.readUInt16LE(0), 64);
  assert.equal(packed.readUInt16LE(2), 0);
  assert.equal(packed.readUInt16LE(4), 64);
  assert.equal(packed.readUInt16LE(6), 64);
  // Check mutated pixel at (x=6, y=5) inside packed tile
  const tilePix = 8 + (5 * 64 + 6) * 4;
  assert.deepEqual([...packed.subarray(tilePix, tilePix + 4)], [0xaa, 0xbb, 0xcc, 0xff]);
});

test("sanitizeUploadFilename strips path traversal and shell metacharacters", () => {
  assert.equal(sanitizeUploadFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeUploadFilename("C:\\Users\\test\\report (1).pdf"), "report _1_.pdf");
  assert.equal(sanitizeUploadFilename(".hidden;rm -rf foo"), "hidden_rm -rf foo");
  assert.match(sanitizeUploadFilename(".hidden;rm -rf /"), /^upload-\d+\.bin$/);
  assert.match(sanitizeUploadFilename("..."), /^upload-\d+\.bin$/);
});

test("sliding OIDC session renewal re-issues cookie only once below half TTL", async () => {
  const webRoot = await mkdtemp(join(tmpdir(), "kerndesk-session-"));
  const cfg = cloudronConfig(cloudron)!;
  const server = createApp({ webRoot, config: cfg, localMode: false }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const key = new Uint8Array(hkdfSync("sha256", cfg.secret, cfg.origin.origin, "kerndesk-cookie-v1", 32));
    const fields = { storageId: "a".repeat(64), name: "Alice" };

    // Fresh cookie (7h remaining > 4h threshold): should NOT emit Set-Cookie
    const freshJwt = await new SignJWT(fields)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(cfg.origin.origin)
      .setAudience("session")
      .setIssuedAt()
      .setExpirationTime("7h")
      .sign(key);
    const freshRes = await fetch(`${base}/api/session`, {
      headers: { Cookie: `__Host-kerndesk-session=${freshJwt}` },
    });
    assert.equal(freshRes.status, 200);
    assert.equal(freshRes.headers.get("set-cookie"), null);

    // Aging cookie (2h remaining < 4h threshold): MUST re-issue renewed 8h cookie
    const agingJwt = await new SignJWT(fields)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(cfg.origin.origin)
      .setAudience("session")
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(key);
    const agingRes = await fetch(`${base}/api/session`, {
      headers: { Cookie: `__Host-kerndesk-session=${agingJwt}` },
    });
    assert.equal(agingRes.status, 200);
    const renewed = agingRes.headers.get("set-cookie") ?? "";
    assert.match(renewed, /__Host-kerndesk-session=/);
    assert.match(renewed, /Max-Age=28800/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    await rm(webRoot, { recursive: true, force: true });
  }
});



