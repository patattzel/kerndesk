import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app.js";
import { cloudronConfig } from "../src/server/auth.js";
import { mirrorUrl } from "../src/server/mirror.js";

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
