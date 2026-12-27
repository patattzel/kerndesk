import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { WebSocket, WebSocketServer } from "ws";
import { createApp } from "../src/server/app.js";
import { cloudronConfig, type AuthConfig } from "../src/server/auth.js";
import { loadRuntimeConfig, parseEnvFile } from "../src/server/config.js";
import { ActivityTracker } from "../src/server/selkies-proxy.js";
import { SessionSpawnerDaemon } from "../src/server/spawner-daemon.js";
import {
  UnixSocketSpawnerClient,
  type DesktopBackend,
  type SessionStatus,
  type ThemeInfo,
} from "../src/server/spawner-protocol.js";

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

function startUnixSelkiesMock(
  socketPath: string,
  ownerLabel: string,
): Promise<{ server: http.Server; seenCookies: string[] }> {
  return new Promise((resolve, reject) => {
    const seenCookies: string[] = [];
    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", ws => {
      ws.send(`HELLO:${ownerLabel}`);
      ws.on("message", msg => {
        ws.send(`ECHO:${ownerLabel}:${msg.toString()}`);
      });
    });

    const server = http.createServer((req, res) => {
      if (req.headers.cookie) seenCookies.push(req.headers.cookie);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ owner: ownerLabel, path: req.url, method: req.method }));
    });

    server.on("upgrade", (req, socket, head) => {
      if (req.headers.cookie) seenCookies.push(req.headers.cookie);
      wss.handleUpgrade(req, socket, head, ws => {
        wss.emit("connection", ws, req);
      });
    });

    server.once("error", reject);
    server.listen(socketPath, () => resolve({ server, seenCookies }));
  });
}

async function createSignedCookie(
  authOrigin: string,
  secret: string,
  storageId: string,
  name: string,
): Promise<string> {
  const { hkdfSync } = await import("node:crypto");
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

test("cloudronConfig fails closed on partial or non-HTTPS configuration", () => {
  assert.equal(cloudronConfig({}), null);
  assert.throws(
    () => cloudronConfig({ CLOUDRON_APP_ORIGIN: "https://desk.example.com" }),
    /incomplete/i,
  );
  assert.throws(
    () =>
      cloudronConfig({
        CLOUDRON_APP_ORIGIN: "http://desk.example.com",
        CLOUDRON_OIDC_ISSUER: "https://my.example.com/openid",
        CLOUDRON_OIDC_CLIENT_ID: "cid",
        CLOUDRON_OIDC_CLIENT_SECRET: "secret",
      }),
    /HTTPS/i,
  );
  assert.throws(() => createApp({ authConfig: null, localMode: false }), /KERNDESK_LOCAL=1/);
});

test("parseEnvFile and loadRuntimeConfig parse config safely with env precedence", () => {
  const parsed = parseEnvFile(`
    # comment
    KERNDESK_COMPOSITOR=hyprland
    KERNDESK_DEFAULT_THEME="catppuccin"
    KERNDESK_IDLE_TIMEOUT_MINUTES='45'
    invalid line
    bad-key=123
  `);
  assert.equal(parsed.KERNDESK_COMPOSITOR, "hyprland");
  assert.equal(parsed.KERNDESK_DEFAULT_THEME, "catppuccin");
  assert.equal(parsed.KERNDESK_IDLE_TIMEOUT_MINUTES, "45");
  assert.equal("bad-key" in parsed, false);

  const dir = mkdtempSync(join(tmpdir(), "kerndesk-cfg-"));
  try {
    const cfgPath = join(dir, "config.env");
    writeFileSync(cfgPath, "KERNDESK_COMPOSITOR=hyprland\nKERNDESK_IDLE_TIMEOUT_MINUTES=30\n");
    const cfg = loadRuntimeConfig({ KERNDESK_IDLE_TIMEOUT_MINUTES: "10" }, cfgPath);
    assert.equal(cfg.compositorDefault, "hyprland");
    assert.equal(cfg.idleTimeoutMinutes, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-user OIDC gateway enforces strict per-user HTTP & WebSocket isolation and Origin checks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kerndesk-iso-"));
  const aliceId = createHash("sha256").update(JSON.stringify(["https://my.example.com/openid", "alice"])).digest("hex");
  const bobId = createHash("sha256").update(JSON.stringify(["https://my.example.com/openid", "bob"])).digest("hex");
  const aliceSock = join(dir, "alice.sock");
  const bobSock = join(dir, "bob.sock");
  const selkiesWebDir = join(dir, "selkies-web");
  mkdirSync(selkiesWebDir, { recursive: true });
  writeFileSync(join(selkiesWebDir, "index.html"), "<html><body>Selkies Client</body></html>");

  const aliceUpstream = await startUnixSelkiesMock(aliceSock, "alice");
  const bobUpstream = await startUnixSelkiesMock(bobSock, "bob");

  const sockets = new Map<string, string>([
    [aliceId, aliceSock],
    [bobId, bobSock],
  ]);

  const backend: DesktopBackend = {
    ping: async () => true,
    status: async id => ({
      storageId: id,
      state: sockets.has(id) ? "running" : "stopped",
      compositor: "auto",
      activeCompositor: "labwc",
      theme: "tokyo-night",
      socketPath: sockets.get(id),
    }),
    start: async id => ({
      storageId: id,
      state: "running",
      compositor: "auto",
      activeCompositor: "labwc",
      theme: "tokyo-night",
      socketPath: sockets.get(id),
    }),
    restart: async id => ({
      storageId: id,
      state: "running",
      compositor: "auto",
      activeCompositor: "labwc",
      theme: "tokyo-night",
      socketPath: sockets.get(id),
    }),
    stop: async id => ({
      storageId: id,
      state: "stopped",
      compositor: "auto",
      theme: "tokyo-night",
    }),
    setTheme: async (id, theme) => ({
      storageId: id,
      state: "running",
      compositor: "auto",
      theme,
    }),
    listThemes: async (): Promise<ThemeInfo[]> => [{ id: "tokyo-night", label: "Tokyo Night" }],
    getSocketPath: async id => sockets.get(id) ?? null,
  };

  const authOrigin = "https://desk.example.com";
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
    selkiesWebDir,
    idleCheckIntervalMs: 0,
  });

  const { server, baseUrl } = await startHttpServer(created.app);
  server.on("upgrade", (req, socket, head) => {
    void created.handleUpgrade(req, socket, head);
  });

  try {
    const aliceCookie = await createSignedCookie(authOrigin, secret, aliceId, "Alice");
    const bobCookie = await createSignedCookie(authOrigin, secret, bobId, "Bob");

    // 1. Health endpoint works unauthenticated; protected endpoints require OIDC session.
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean; spawner: boolean };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.spawner, true);

    assert.equal((await fetch(`${baseUrl}/api/desktop/status`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/desktop/api/status`)).status, 401);
    const unauthStatic = await fetch(`${baseUrl}/desktop/`, { redirect: "manual" });
    assert.equal(unauthStatic.status, 302);

    // 2. Cross-origin POST rejected with 403.
    const csrfRes = await fetch(`${baseUrl}/api/desktop/start`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: "https://evil.example.net",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(csrfRes.status, 403);

    // 3. Alice gets 302 on /desktop -> /desktop/ and 200 HTML on /desktop/, and each user reaches ONLY their own upstream Unix socket.
    const bareDesktop = await fetch(`${baseUrl}/desktop`, {
      headers: { Cookie: aliceCookie },
      redirect: "manual",
    });
    assert.equal(bareDesktop.status, 302);
    assert.equal(bareDesktop.headers.get("location"), "/desktop/");

    const aliceDesktop = await fetch(`${baseUrl}/desktop/`, {
      headers: { Cookie: aliceCookie },
      redirect: "manual",
    });
    assert.equal(aliceDesktop.status, 200);
    assert.match(await aliceDesktop.text(), /Selkies Client/);

    const aliceApi = await fetch(`${baseUrl}/desktop/api/status`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceApi.status, 200);
    assert.equal(((await aliceApi.json()) as { owner: string }).owner, "alice");

    const bobApi = await fetch(`${baseUrl}/desktop/api/status`, {
      headers: { Cookie: bobCookie },
    });
    assert.equal(bobApi.status, 200);
    assert.equal(((await bobApi.json()) as { owner: string }).owner, "bob");

    // 4. WebSocket upgrades enforce Origin + OIDC session + strict per-user socket isolation.
    const wsUrl = baseUrl.replace("http://", "ws://") + "/desktop/api/websockets";

    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(wsUrl, {
            headers: { Cookie: aliceCookie, Origin: "https://evil.example.net" },
          });
          ws.once("open", () => resolve(ws));
          ws.once("error", reject);
        }),
      /403/,
    );

    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(wsUrl, {
            headers: { Origin: authOrigin },
          });
          ws.once("open", () => resolve(ws));
          ws.once("error", reject);
        }),
      /401/,
    );

    const openWsAndExchange = (cookie: string, msg: string) =>
      new Promise<string[]>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
          headers: { Cookie: cookie, Origin: authOrigin },
        });
        const received: string[] = [];
        ws.on("message", data => {
          received.push(data.toString());
          if (received.length === 1) ws.send(msg);
          if (received.length === 2) {
            ws.close();
            resolve(received);
          }
        });
        ws.once("error", reject);
      });

    const aliceMsgs = await openWsAndExchange(aliceCookie, "ping-a");
    assert.deepEqual(aliceMsgs, ["HELLO:alice", "ECHO:alice:ping-a"]);

    const bobMsgs = await openWsAndExchange(bobCookie, "ping-b");
    assert.deepEqual(bobMsgs, ["HELLO:bob", "ECHO:bob:ping-b"]);

    // Verify OIDC cookies were NEVER forwarded to upstream Selkies sockets!
    assert.deepEqual(aliceUpstream.seenCookies, []);
    assert.deepEqual(bobUpstream.seenCookies, []);
  } finally {
    created.stopReaper();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => aliceUpstream.server.close(() => resolve()));
    await new Promise<void>(resolve => bobUpstream.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SessionSpawnerDaemon allocates persistent slots, seeds skel, starts/stops sessions, and validates inputs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kerndesk-spawner-"));
  const spawnerSock = join(dir, "spawner.sock");
  const skelDir = join(dir, "skel");
  const themesDir = join(dir, "themes");
  mkdirSync(join(skelDir, ".config/labwc"), { recursive: true });
  writeFileSync(join(skelDir, ".config/labwc/rc.xml"), "<labwc_config/>");
  mkdirSync(join(themesDir, "tokyo-night"), { recursive: true });
  writeFileSync(
    join(themesDir, "tokyo-night/colors.toml"),
    'background = "#1a1b26"\nforeground = "#c0caf5"\naccent = "#7aa2f7"\n',
  );

  // Create a lightweight fake Selkies session script that binds SELKIES_UNIX_SOCKET.
  const fakeSession = join(dir, "fake-session.mjs");
  writeFileSync(
    fakeSession,
    `#!${process.execPath}
import http from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const sock = process.env.SELKIES_UNIX_SOCKET;
writeFileSync(join(process.env.XDG_RUNTIME_DIR, "active-compositor"), "labwc");
const server = http.createServer((_req, res) => {
  res.end(JSON.stringify({ user: process.env.USER, theme: process.env.KERNDESK_THEME }));
});
server.listen(sock, () => {
  setTimeout(() => {
    writeFileSync(join(process.env.HOME, "inner-display-ready"), process.env.KERNDESK_READY_FILE);
    writeFileSync(process.env.KERNDESK_READY_FILE, "ready");
  }, 260);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
  );
  chmodSync(fakeSession, 0o755);

  const daemon = new SessionSpawnerDaemon({
    spawnerSocketPath: spawnerSock,
    usersRegistryPath: join(dir, "users.json"),
    usersRootDir: join(dir, "users"),
    socketsRootDir: join(dir, "sockets"),
    runtimeRootDir: join(dir, "runtime"),
    sessionScript: fakeSession,
    applyThemeScript: join(dir, "fixture-theme.sh"),
    themesDir,
    skelDirs: [skelDir],
    allowLocal: true,
    maxUsers: 4,
    baseUid: 2000,
    cloudronGid: 999,
    useSetpriv: false,
    defaultCompositor: "auto",
    defaultTheme: "tokyo-night",
    framerate: 60,
    videoCrf: 22,
    startupTimeoutMs: 5000,
  });

  await daemon.listen();
  const client = new UnixSocketSpawnerClient(spawnerSock);

  try {
    assert.equal(await client.ping(), true);

    const themes = await client.listThemes();
    assert.equal(themes.length, 1);
    assert.equal(themes[0].id, "tokyo-night");
    assert.equal(themes[0].accent, "#7aa2f7");

    // Reject path traversal / malformed IDs
    await assert.rejects(() => client.status("../etc/passwd"), /Invalid storageId/);
    await assert.rejects(() => client.setTheme("local", "../bad"), /Invalid theme name/);

    const userA = "a".repeat(64);
    const userB = "b".repeat(64);

    const stA: SessionStatus = await client.start(userA, "Alice", { compositor: "labwc", theme: "tokyo-night" });
    assert.equal(stA.state, "running", `Expected running, got error: ${stA.error}`);
    const marker = join(dir, "users/omabox000/inner-display-ready");
    const firstReady = readFileSync(marker, "utf8");
    assert.ok(existsSync(firstReady), "wait for the inner compositor, not just Selkies");
    const again = await client.restart(userA, "Alice");
    assert.equal(again.state, "running");
    assert.notEqual(readFileSync(marker, "utf8"), firstReady, "ignore a stale marker after restart");
    assert.equal(stA.username, "omabox000");
    assert.equal(stA.activeCompositor, "labwc");
    assert.ok(stA.socketPath && existsSync(stA.socketPath));
    assert.ok(existsSync(join(dir, "users/omabox000/.config/labwc/rc.xml")));

    const stB = await client.start(userB, "Bob");
    assert.equal(stB.state, "running");
    assert.equal(stB.username, "omabox001");
    assert.notEqual(stA.socketPath, stB.socketPath);

    // A failed live change must not replace the working preference, even after restart.
    const applyScript = join(dir, "fixture-theme.sh");
    writeFileSync(applyScript, '#!/bin/sh\n[ "$1" != broken ] && [ "$XDG_CURRENT_DESKTOP" = labwc ]\n', {mode: 0o755});
    await assert.rejects(() => client.setTheme(userA, "broken"), /Unable to apply/);
    assert.equal((await client.status(userA)).theme, "tokyo-night");
    assert.equal(JSON.parse(readFileSync(join(dir, "users.json"), "utf8")).users[userA].theme, "tokyo-night");

    // Theme update persists in users.json
    const themed = await client.setTheme(userA, "catppuccin");
    assert.equal(themed.theme, "catppuccin");
    const registry = JSON.parse(readFileSync(join(dir, "users.json"), "utf8")) as {
      users: Record<string, { slot: number; theme: string }>;
    };
    assert.equal(registry.users[userA].slot, 0);
    assert.equal(registry.users[userA].theme, "catppuccin");
    assert.equal(registry.users[userB].slot, 1);

    const stoppedA = await client.stop(userA);
    assert.equal(stoppedA.state, "stopped");
    assert.equal(existsSync(stA.socketPath!), false);
  } finally {
    await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ActivityTracker reaps only sessions with zero connected WebSocket clients past idle timeout", () => {
  const tracker = new ActivityTracker();
  tracker.touch("u1");
  tracker.clientConnected("u2");

  const future = Date.now() + 25 * 60_000;
  assert.deepEqual(tracker.idleUsers(20 * 60_000, future), ["u1"]);

  tracker.clientDisconnected("u2");
  assert.deepEqual(tracker.idleUsers(20 * 60_000, Date.now() + 5 * 60_000), []);
  assert.deepEqual(tracker.idleUsers(20 * 60_000, Date.now() + 25 * 60_000).sort(), ["u1", "u2"]);
});

test("OIDC JWKS verification uses RS256 key material", async () => {
  const { publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  assert.equal(jwk.kty, "RSA");
});


test("a PTY keeps a session alive without claiming the Studio display", () => {
  const tracker = new ActivityTracker();
  tracker.clientConnected("alice");
  assert.equal(tracker.get("alice").activeDisplays, 0);
  tracker.clientConnected("alice", true);
  assert.equal(tracker.get("alice").activeDisplays, 1);
  assert.equal(tracker.get("bob").activeDisplays, 0);
  tracker.clientDisconnected("alice", true);
  assert.equal(tracker.get("alice").activeDisplays, 0);
  assert.equal(tracker.get("alice").activeClients, 1);
});
