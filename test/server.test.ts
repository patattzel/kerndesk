import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createApp } from "../src/server/app.js";
import { cloudronConfig } from "../src/server/auth.js";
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

test("SafeWispServer blocks private, loopback, metadata, NAT64, and Cloudron IP ranges", () => {
  for (const blocked of [
    "0.0.0.0",
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.10",
    "172.18.0.1",
    "192.168.1.1",
    "224.0.0.1",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "64:ff9b::10.0.0.1",
    "2002:7f00:0001::1",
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

test("WebSocket Wisp relay enforces Origin and session authentication and completes Wisp handshake", async () => {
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
    goodWs.close();
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await wisp.close();
    await rm(webRoot, { recursive: true, force: true });
  }
});

test("browser disk-image endpoint enforces active lease and serves HTTP 206 Range with ETag", async () => {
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

    // Write a marker block via PUT /disk and read it back via GET /disk-image Range
    const block = new Uint8Array(4096);
    block.set(new TextEncoder().encode("KERNDESK_SMP_OK"), 0);
    const put = await fetch(`${base}/api/desktop/disk?offset=0&length=4096`, {
      method: "PUT",
      headers: { Origin: base, "X-KernDesk-Lease": token, "Content-Type": "application/octet-stream" },
      body: block,
    });
    assert.equal(put.status, 204);

    const rangeRes = await fetch(`${base}/api/desktop/disk-image`, { headers: { Range: "bytes=0-4095" } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-4095/${size}`);
    assert.equal(rangeRes.headers.get("etag"), etag);
    const got = new Uint8Array(await rangeRes.arrayBuffer());
    assert.equal(got.length, 4096);
    assert.equal(new TextDecoder().decode(got.subarray(0, 15)), "KERNDESK_SMP_OK");

    // Out-of-bounds range -> 416
    const oob = await fetch(`${base}/api/desktop/disk-image`, { headers: { Range: `bytes=${size}-${size + 10}` } });
    assert.equal(oob.status, 416);

    // Release lease -> subsequent disk-image read fails with 409
    const closeRes = await fetch(`${base}/api/desktop/session`, {
      method: "DELETE",
      headers: { Origin: base, "X-KernDesk-Lease": token },
    });
    assert.equal(closeRes.status, 200);
    const afterClose = await fetch(`${base}/api/desktop/disk-image`, { headers: { Range: "bytes=0-4095" } });
    assert.equal(afterClose.status, 409);
  } finally {
    await disks.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});


