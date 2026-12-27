import assert from "node:assert/strict";
import { createHash, hkdfSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { SignJWT } from "jose";
import { WebSocket, WebSocketServer } from "ws";
import { createApp } from "../src/server/app.js";
import type { AuthConfig } from "../src/server/auth.js";
import { encodePtyInputFrame, encodePtyResizeFrame } from "../src/server/selkies-proxy.js";
import {
  buildWtypeKeyArgs,
  parsePngDimensions,
  SessionSpawnerDaemon,
} from "../src/server/spawner-daemon.js";
import {
  isValidWorkspaceSlug,
  UnixSocketSpawnerClient,
  validateDesktopActions,
} from "../src/server/spawner-protocol.js";
import { ApiTokenStore, hasTokenScope, TOKEN_PREFIX } from "../src/server/tokens.js";

function makeValidPngBuffer(width: number, height: number): Buffer {
  // Minimal valid 8-bit RGB PNG with exact width & height in IHDR
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawScanlines = Buffer.alloc(height * (1 + Math.min(width, 4) * 3));
  const idat = zlib.deflateSync(rawScanlines);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function createSignedCookie(
  authOrigin: string,
  secret: string,
  storageId: string,
  name: string,
): Promise<string> {
  const key = new Uint8Array(hkdfSync("sha256", secret, authOrigin, "kerndesk-cookie-v1", 32));
  const token = await new SignJWT({ storageId, name })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(authOrigin)
    .setAudience("session")
    .setIssuedAt()
    .setExpirationTime("8h")
    .sign(key);
  return `__Host-kerndesk-session=${token}`;
}

test("ApiTokenStore hashes kdk_ tokens with SHA-256 (0600), enforces scopes, expiry, and revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kerndesk-tok-"));
  try {
    const store = new ApiTokenStore(dir);
    const alice = "a".repeat(64);
    const bob = "b".repeat(64);

    const created = await store.createToken(
      { storageId: alice, displayName: "Alice" },
      { name: "Rakazo Bridge", scope: "exec", ttlDays: 30 },
    );
    assert.ok(created.token.startsWith(TOKEN_PREFIX));
    assert.equal(created.summary.name, "Rakazo Bridge");
    assert.equal(created.summary.scope, "exec");
    assert.equal(created.summary.prefix, created.token.slice(0, 12));

    // Verify 0600 mode and that plaintext token is NEVER persisted to disk
    const tokenFile = join(dir, "tokens.json");
    const rawJson = readFileSync(tokenFile, "utf8");
    assert.equal(rawJson.includes(created.token), false);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);

    // Reload from disk in a fresh store instance
    const reloaded = new ApiTokenStore(dir);
    const verified = reloaded.verifyBearer(created.token);
    assert.ok(verified);
    assert.equal(verified.storageId, alice);
    assert.equal(verified.displayName, "Alice");
    assert.equal(verified.scope, "exec");

    assert.equal(hasTokenScope(verified.scope, "read"), true);
    assert.equal(hasTokenScope(verified.scope, "exec"), true);
    assert.equal(hasTokenScope(verified.scope, "full"), false);

    // Reject wrong prefix, malformed, or cross-user revocation
    assert.equal(reloaded.verifyBearer("kbx_" + created.token.slice(4)), null);
    assert.equal(reloaded.verifyBearer(created.token + "x"), null);
    assert.equal(await reloaded.revokeToken(bob, created.summary.id), false);
    assert.equal(reloaded.listForUser(bob).length, 0);
    assert.equal(reloaded.listForUser(alice).length, 1);

    assert.equal(await reloaded.revokeToken(alice, created.summary.id), true);
    assert.equal(reloaded.verifyBearer(created.token), null);

    // Simulate Cloudron `/app/data` (0755 root:root -> non-writable directory to `cloudron`)
    // with pre-created `0600 cloudron:cloudron` `/app/data/tokens.json`.
    chmodSync(dir, 0o555);
    const createdReadonlyDir = await reloaded.createToken(
      { storageId: bob, displayName: "Bob" },
      { name: "Cloudron Prod", scope: "read" },
    );
    assert.equal(new ApiTokenStore(dir).verifyBearer(createdReadonlyDir.token)?.storageId, bob);
  } finally {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("protocol validators enforce workspace slug rules, PNG dimensions, wtype chords, and action schemas", () => {
  assert.equal(isValidWorkspaceSlug("bot-123_abc.v1"), true);
  assert.equal(isValidWorkspaceSlug("."), false);
  assert.equal(isValidWorkspaceSlug(".."), false);
  assert.equal(isValidWorkspaceSlug("../escape"), false);
  assert.equal(isValidWorkspaceSlug("a/b"), false);
  assert.equal(isValidWorkspaceSlug(""), false);

  const png = makeValidPngBuffer(1280, 800);
  assert.deepEqual(parsePngDimensions(png), { width: 1280, height: 800 });
  assert.equal(parsePngDimensions(Buffer.from("not-a-png")), null);

  assert.deepEqual(buildWtypeKeyArgs("c", ["ctrl"]), ["-M", "ctrl", "-k", "c", "-m", "ctrl"]);
  assert.deepEqual(buildWtypeKeyArgs("Enter", ["ctrl", "shift"]), [
    "-M",
    "ctrl",
    "-M",
    "shift",
    "-k",
    "Return",
    "-m",
    "shift",
    "-m",
    "ctrl",
  ]);
  assert.deepEqual(buildWtypeKeyArgs("x"), ["--", "x"]);

  assert.equal(validateDesktopActions([]).ok, false);
  assert.equal(validateDesktopActions([], true).ok, true);
  assert.equal(
    validateDesktopActions(Array.from({ length: 25 }, () => ({ kind: "wait", ms: 10 }))).ok,
    false,
  );
  assert.equal(
    validateDesktopActions([
      { kind: "pointer", x: 100, y: 200, button: "left", type: "click" },
      { kind: "scroll", direction: "down", amount: 3, x: 50, y: 60 },
      { kind: "key", key: "Enter", modifiers: ["ctrl"] },
      { kind: "clipboard", text: "hello" },
    ]).ok,
    true,
  );
});

test("end-to-end Bearer auth, scope isolation, X-Kerndesk-Workspace confinement, NDJSON exec, screenshot, GUI actions, PTY WS, and Streamable HTTP /mcp", async () => {
  // macOS TMPDIR can consume most of the AF_UNIX path budget before the PTY UUID.
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "kerndesk-e2e-"));
  const spawnerSock = join(dir, "spawner.sock");
  const dataDir = join(dir, "data");
  const binDir = join(dir, "mock-wayland-bin");
  const waylandLogPath = join(dir, "wayland-calls.log");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  // Fake Selkies session script speaking HTTP + WebSocket on SELKIES_UNIX_SOCKET and confirming header stripping
  const fakeSession = join(dir, "fake-session.mjs");
  const wsModuleUrl = new URL("../node_modules/ws/index.js", import.meta.url).href;
  writeFileSync(
    fakeSession,
    `#!${process.execPath}
import http from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import wsPkg from ${JSON.stringify(wsModuleUrl)};
const { WebSocketServer } = wsPkg;

const sock = process.env.SELKIES_UNIX_SOCKET;
writeFileSync(join(process.env.XDG_RUNTIME_DIR, "active-compositor"), "labwc");
const wss = new WebSocketServer({ noServer: true });
wss.on("connection", (ws, req) => {
  ws.send(JSON.stringify({
    user: process.env.USER,
    hasAuth: Boolean(req.headers.authorization),
    hasCookie: Boolean(req.headers.cookie),
  }));
});
const server = http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({
    user: process.env.USER,
    hasAuth: Boolean(req.headers.authorization),
    hasCookie: Boolean(req.headers.cookie),
  }));
});
server.on("upgrade", (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
});
server.listen(sock, () => writeFileSync(process.env.KERNDESK_READY_FILE, "ready"));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
  );
  chmodSync(fakeSession, 0o755);

  // Mock Wayland CLI tools (`grim`, `wlrctl`, `wtype`, `wl-copy`) to verify Wayland GUI pipeline deterministically
  const samplePng = makeValidPngBuffer(1280, 800);
  const samplePngFile = join(dir, "sample.png");
  writeFileSync(samplePngFile, samplePng);

  const writeMockBin = (name: string, body: string) => {
    const target = join(binDir, name);
    writeFileSync(target, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(target, 0o755);
  };

  writeMockBin("grim", `cat ${JSON.stringify(samplePngFile)}`);
  writeMockBin(
    "wlrctl",
    `printf 'wlrctl %s\\n' "$*" >> ${JSON.stringify(waylandLogPath)}
if [ "\${1:-}" = "toplevel" ] && [ "\${2:-}" = "list" ]; then
  echo "chromium: Omarchy Docs - Chromium"
fi`,
  );
  writeMockBin("wtype", `printf 'wtype %s\\n' "$*" >> ${JSON.stringify(waylandLogPath)}`);
  writeMockBin("wl-copy", `printf 'wl-copy %s\\n' "$(cat)" >> ${JSON.stringify(waylandLogPath)}`);

  const daemon = new SessionSpawnerDaemon({
    spawnerSocketPath: spawnerSock,
    usersRegistryPath: join(dataDir, "users.json"),
    usersRootDir: join(dataDir, "users"),
    socketsRootDir: join(dir, "sockets"),
    runtimeRootDir: join(dir, "runtime"),
    sessionScript: fakeSession,
    applyThemeScript: join(dir, "noop-theme.sh"),
    themesDir: join(dir, "themes"),
    skelDirs: [],
    allowLocal: false,
    maxUsers: 8,
    baseUid: 2000,
    cloudronGid: 999,
    useSetpriv: false,
    defaultCompositor: "auto",
    defaultTheme: "tokyo-night",
    framerate: 60,
    videoCrf: 22,
    startupTimeoutMs: 5000,
    waylandToolEnvPath: binDir,
  });

  await daemon.listen();
  const backend = new UnixSocketSpawnerClient(spawnerSock);

  const authOrigin = "https://kerndesk.example.com";
  const secret = "test-oidc-secret-value-at-least-32-chars";
  const authConfig: AuthConfig = {
    origin: new URL(authOrigin),
    issuer: new URL("https://my.example.com/openid"),
    clientId: "kerndesk-client",
    secret,
  };

  const created = createApp({
    authConfig,
    localMode: false,
    backend,
    dataDir,
    idleCheckIntervalMs: 0,
  });

  const { server, baseUrl } = await startHttpServer(created.app);
  server.on("upgrade", (req, socket, head) => {
    void created.handleUpgrade(req, socket, head);
  });

  try {
    const aliceId = createHash("sha256")
      .update(JSON.stringify(["https://my.example.com/openid", "alice"]))
      .digest("hex");
    const aliceCookie = await createSignedCookie(authOrigin, secret, aliceId, "Alice");

    // 1. Mint read-only and full API tokens via OIDC browser session (enforcing Origin CSRF)
    const crossOriginMint = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: "https://evil.example.net",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "evil", scope: "full" }),
    });
    assert.equal(crossOriginMint.status, 403);

    const readMintRes = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: authOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Observer", scope: "read" }),
    });
    assert.equal(readMintRes.status, 201);
    const readToken = ((await readMintRes.json()) as { token: string }).token;

    const fullMintRes = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: authOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Rakazo Supervisor", scope: "full" }),
    });
    assert.equal(fullMintRes.status, 201);
    const fullToken = ((await fullMintRes.json()) as { token: string }).token;

    const apps = `${baseUrl}/api/desktop/apps`;
    assert.equal((await fetch(apps)).status, 401);
    assert.equal((await fetch(apps, { headers: { Authorization: `Bearer ${fullToken}` } })).status, 403);
    const modify = (headers: Record<string, string>, id = "hype", action = "add") =>
      fetch(apps, { method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ id, action }) });
    const sessionHeaders = { Cookie: aliceCookie, Origin: authOrigin };
    assert.equal((await modify({ Authorization: `Bearer ${fullToken}` })).status, 403);
    assert.equal((await modify({ ...sessionHeaders, Origin: "https://other.example.org" })).status, 403);
    assert.equal((await modify(sessionHeaders, "../hype")).status, 400);
    assert.equal((await modify(sessionHeaders, "hype", "exec")).status, 400);
    assert.equal((await modify(sessionHeaders)).status, 409, "desktop must already be running");

    // 2. API tokens can NEVER list, mint, or delete API tokens, and invalid Bearer never falls back to Cookie!
    const tokenMintAttempt = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fullToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "escalate", scope: "full" }),
    });
    assert.equal(tokenMintAttempt.status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/tokens`, { headers: { Authorization: `Bearer ${fullToken}` } })).status,
      403,
    );
    const badBearerWithCookie = await fetch(`${baseUrl}/api/desktop/status`, {
      headers: {
        Authorization: "Bearer kdk_invalid_token_value_1234567890",
        Cookie: aliceCookie,
      },
    });
    assert.equal(badBearerWithCookie.status, 401);

    // 3. Scope enforcement: `read` token cannot start desktop, exec, write files, or run actions
    assert.equal(
      (
        await fetch(`${baseUrl}/api/desktop/start`, {
          method: "POST",
          headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/desktop/exec`, {
          method: "POST",
          headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ command: "id" }),
        })
      ).status,
      403,
    );

    // 4. `full` Bearer token starts desktop WITHOUT browser Origin header, proxies Selkies HTTP & WS while stripping Authorization
    const startRes = await fetch(`${baseUrl}/api/desktop/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ compositor: "labwc" }),
    });
    assert.equal(startRes.status, 200);

    const selkiesHttp = await fetch(`${baseUrl}/desktop/api/info`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    assert.equal(selkiesHttp.status, 200);
    assert.deepEqual(await selkiesHttp.json(), {
      user: "omabox000",
      hasAuth: false,
      hasCookie: false,
    });

    const selkiesWsUrl = baseUrl.replace("http://", "ws://") + "/desktop/api/websockets";
    // `read` token rejected on Selkies WS upgrade (since Selkies WS carries input)
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(selkiesWsUrl, {
            headers: { Authorization: `Bearer ${readToken}` },
          });
          ws.once("open", () => resolve(ws));
          ws.once("error", reject);
        }),
      /403/,
    );

    const wsPayload = await new Promise<{ user: string; hasAuth: boolean; hasCookie: boolean }>((resolve, reject) => {
      const ws = new WebSocket(selkiesWsUrl, {
        headers: { Authorization: `Bearer ${fullToken}` },
      });
      ws.once("message", raw => {
        ws.close();
        resolve(JSON.parse(raw.toString()) as { user: string; hasAuth: boolean; hasCookie: boolean });
      });
      ws.once("error", reject);
    });
    assert.deepEqual(wsPayload, { user: "omabox000", hasAuth: false, hasCookie: false });

    // 5. Confined files + X-Kerndesk-Workspace isolation & symlink escape rejection
    const badWsRes = await fetch(`${baseUrl}/api/desktop/files`, {
      headers: {
        Authorization: `Bearer ${readToken}`,
        "X-Kerndesk-Workspace": "../escape",
      },
    });
    assert.equal(badWsRes.status, 400);

    const writeRes = await fetch(`${baseUrl}/api/desktop/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fullToken}`,
        "X-Kerndesk-Workspace": "bot-alpha",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        path: "scripts/hello.sh",
        content: Buffer.from("#!/bin/sh\necho hi-from-alpha\n", "utf8").toString("base64"),
        executable: true,
      }),
    });
    assert.equal(writeRes.status, 200);

    // Traversal outside workspace rejected with 400
    const traversalRead = await fetch(`${baseUrl}/api/desktop/files?path=../../users.json&mode=read`, {
      headers: {
        Authorization: `Bearer ${readToken}`,
        "X-Kerndesk-Workspace": "bot-alpha",
      },
    });
    assert.equal(traversalRead.status, 400);

    // Symlink inside workspace pointing outside workspace is skipped in list and rejected on read
    const alphaRoot = join(dataDir, "users/omabox000/Workspaces/bot-alpha");
    const outside = join(dataDir, "outside-fixture");
    writeFileSync(outside, "fixture");
    symlinkSync(outside, join(alphaRoot, "escape-link"));

    const listAlpha = await fetch(`${baseUrl}/api/desktop/files?mode=list`, {
      headers: {
        Authorization: `Bearer ${readToken}`,
        "X-Kerndesk-Workspace": "bot-alpha",
      },
    });
    assert.equal(listAlpha.status, 200);
    const listedFiles = ((await listAlpha.json()) as { files: Array<{ path: string; kind: string }> }).files;
    assert.deepEqual(
      listedFiles.map(f => ({ path: f.path, kind: f.kind })),
      [{ path: "scripts", kind: "dir" }],
    );

    const symlinkRead = await fetch(`${baseUrl}/api/desktop/files?path=escape-link&mode=read`, {
      headers: {
        Authorization: `Bearer ${readToken}`,
        "X-Kerndesk-Workspace": "bot-alpha",
      },
    });
    assert.equal(symlinkRead.status, 400);

    // Another workspace (`bot-beta`) does not see `bot-alpha`'s files
    const listBeta = await fetch(`${baseUrl}/api/desktop/files?mode=list`, {
      headers: {
        Authorization: `Bearer ${readToken}`,
        "X-Kerndesk-Workspace": "bot-beta",
      },
    });
    assert.equal(listBeta.status, 200);
    assert.deepEqual(((await listBeta.json()) as { files: unknown[] }).files, []);

    // maxBytes enforcement returns 413
    const tooLargeRead = await fetch(`${baseUrl}/api/desktop/files?path=scripts/hello.sh&mode=read&maxBytes=5`, {
      headers: {
        Authorization: `Bearer ${readToken}`,
        "X-Kerndesk-Workspace": "bot-alpha",
      },
    });
    assert.equal(tooLargeRead.status, 413);

    const okRead = await fetch(`${baseUrl}/api/desktop/files?path=scripts/hello.sh&mode=read`, {
      headers: {
        Authorization: `Bearer ${readToken}`,
        "X-Kerndesk-Workspace": "bot-alpha",
      },
    });
    assert.equal(okRead.status, 200);
    const okReadJson = (await okRead.json()) as { content: string; executable: boolean };
    assert.equal(okReadJson.executable, true);
    assert.match(Buffer.from(okReadJson.content, "base64").toString("utf8"), /hi-from-alpha/);

    // 6. Exec JSON + Streaming NDJSON + `/home/rakazo` cwd rebasing & HOME protection
    const execJsonRes = await fetch(`${baseUrl}/api/desktop/exec`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fullToken}`,
        "X-Kerndesk-Workspace": "bot-alpha",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        argv: ["/bin/sh", "-c", "./scripts/hello.sh && printf '%s' \"$HOME\""],
        cwd: "/home/rakazo",
        env: { HOME: "/home/rakazo", CUSTOM_VAR: "ok" },
      }),
    });
    assert.equal(execJsonRes.status, 200);
    const execBody = (await execJsonRes.json()) as { stdout: string; stderr: string; code: number };
    assert.equal(execBody.code, 0);
    assert.match(execBody.stdout, /hi-from-alpha/);
    assert.ok(execBody.stdout.endsWith(join(dataDir, "users/omabox000")));

    const streamRes = await fetch(`${baseUrl}/api/desktop/exec`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fullToken}`,
        Accept: "application/x-ndjson",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        argv: ["/bin/sh", "-c", "echo line1; echo err1 >&2; exit 7"],
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get("content-type") || "", /application\/x-ndjson/);
    const ndjsonEvents = (await streamRes.text())
      .split("\n")
      .filter(l => l.trim().length > 0)
      .map(l => JSON.parse(l) as { type: string; data?: string; code?: number });
    assert.equal(
      ndjsonEvents.filter(e => e.type === "stdout").map(e => e.data).join("").trim(),
      "line1",
    );
    assert.equal(
      ndjsonEvents.filter(e => e.type === "stderr").map(e => e.data).join("").trim(),
      "err1",
    );
    assert.deepEqual(ndjsonEvents.at(-1), { type: "exit", code: 7 });

    // 7. Screenshot & Batch Wayland GUI Actions (with observe: true)
    const shotRes = await fetch(`${baseUrl}/api/desktop/screenshot`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(shotRes.status, 200);
    const shotJson = (await shotRes.json()) as {
      image: string;
      mimeType: string;
      width: number;
      height: number;
      activeWindow?: { id: string; title?: string };
    };
    assert.equal(shotJson.mimeType, "image/png");
    assert.equal(shotJson.width, 1280);
    assert.equal(shotJson.height, 800);
    assert.deepEqual(shotJson.activeWindow, { id: "chromium", title: "Omarchy Docs - Chromium" });

    const actRes = await fetch(`${baseUrl}/api/desktop/actions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        actions: [
          { kind: "pointer", x: 320, y: 240, button: "left", type: "click" },
          { kind: "clipboard", text: "hello omarchy" },
          { kind: "key", key: "Enter", modifiers: ["ctrl"] },
          { kind: "scroll", direction: "down", amount: 2 },
        ],
        observe: true,
        settleMs: 10,
      }),
    });
    assert.equal(actRes.status, 200);
    const actJson = (await actRes.json()) as {
      completed: number;
      observation?: { width: number; height: number };
    };
    assert.equal(actJson.completed, 4);
    assert.equal(actJson.observation?.width, 1280);

    const waylandCalls = readFileSync(waylandLogPath, "utf8");
    assert.match(waylandCalls, /wlrctl pointer move 320 240/);
    assert.match(waylandCalls, /wlrctl pointer click left/);
    assert.match(waylandCalls, /wl-copy hello omarchy/);
    assert.match(waylandCalls, /wtype -- hello omarchy/);
    assert.match(waylandCalls, /wtype -M ctrl -k Return -m ctrl/);
    assert.match(waylandCalls, /wlrctl pointer scroll 30 0/);

    // 8. Interactive PTY WebSocket (`WS /api/desktop/pty`) with Rakazo binary framing
    const ptyWsUrl =
      baseUrl.replace("http://", "ws://") + "/api/desktop/pty?cols=100&rows=30&framing=rakazo";
    const ptyOutput = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(ptyWsUrl, {
        headers: {
          Authorization: `Bearer ${fullToken}`,
          "X-Kerndesk-Workspace": "bot-alpha",
        },
      });
      let collected = "";
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error(`PTY timed out. Collected: ${collected}`));
      }, 6000);

      ws.once("open", () => {
        ws.send(encodePtyResizeFrame(132, 42));
        ws.send(
          encodePtyInputFrame(
            Buffer.from("printf 'PTY_%s:%s\\n' 'OK' \"$(pwd)\"; exit\n", "utf8"),
          ),
        );
      });
      ws.on("message", chunk => {
        collected += chunk.toString("utf8");
        if (/PTY_OK:[^\r\n]+\r?\n/.test(collected)) {
          clearTimeout(timeout);
          ws.close();
          resolve(collected);
        }
      });
      ws.once("error", err => {
        clearTimeout(timeout);
        reject(err);
      });
    });
    assert.match(ptyOutput, /PTY_OK:.*Workspaces\/bot-alpha/);

    // 9. Streamable HTTP MCP (`/mcp`, 2025-03-26)
    const mcpOptions = await fetch(`${baseUrl}/mcp`, { method: "OPTIONS" });
    assert.equal(mcpOptions.status, 204);
    assert.match(mcpOptions.headers.get("access-control-allow-methods") || "", /POST/);

    const mcpGet = await fetch(`${baseUrl}/mcp`);
    assert.equal(mcpGet.status, 405);
    assert.match(mcpGet.headers.get("allow") || "", /POST/);

    const mcpDel = await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${readToken}` },
    });
    assert.equal(mcpDel.status, 204);

    const mcpInit = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(mcpInit.status, 200);
    const initJson = (await mcpInit.json()) as { result: { protocolVersion: string } };
    assert.equal(initJson.result.protocolVersion, "2025-03-26");

    const mcpNotif = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(mcpNotif.status, 202);

    // `read` token sees only read-scoped tools (`kerndesk_status`, `kerndesk_screenshot`, `kerndesk_list_files`, `kerndesk_read_file`)
    const readToolsRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const readTools = (
      (await readToolsRes.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map(t => t.name);
    assert.deepEqual(readTools, [
      "kerndesk_status",
      "kerndesk_screenshot",
      "kerndesk_list_files",
      "kerndesk_read_file",
    ]);

    // `kerndesk_screenshot` returns multi-part MCP image + text metadata
    const mcpShotRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "kerndesk_screenshot", arguments: {} },
      }),
    });
    const mcpShotBody = (await mcpShotRes.json()) as {
      result: { content: Array<{ type: string; mimeType?: string; data?: string; text?: string }> };
    };
    assert.equal(mcpShotBody.result.content[0].type, "image");
    assert.equal(mcpShotBody.result.content[0].mimeType, "image/png");
    assert.equal(Boolean(mcpShotBody.result.content[0].data), true);
    assert.equal(mcpShotBody.result.content[1].type, "text");

    // `read` token calling `kerndesk_exec` returns MCP isError: true
    const mcpDenied = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "kerndesk_exec", arguments: { command: "id" } },
      }),
    });
    const mcpDeniedJson = (await mcpDenied.json()) as { result: { isError: boolean } };
    assert.equal(mcpDeniedJson.result.isError, true);

    // `full` token sees all 9 MCP tools and executes `kerndesk_exec`
    const fullToolsRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
    });
    const fullTools = (
      (await fullToolsRes.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools;
    assert.equal(fullTools.length, 9);

    const mcpExecRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "kerndesk_exec",
          arguments: { command: "./scripts/hello.sh", workspace: "bot-alpha" },
        },
      }),
    });
    const mcpExecJson = (await mcpExecRes.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.equal(Boolean(mcpExecJson.result.isError), false);
    assert.match(mcpExecJson.result.content[0].text, /hi-from-alpha/);
  } finally {
    created.stopReaper();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
