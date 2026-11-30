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
          .setAudience(clientId).setSubject("stable-subject").setIssuedAt().setExpirationTime("5m").sign(privateKey);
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

  const server = createApp({ webRoot: ".", config: cloudronConfig(cloudron), localMode: false }).listen(0, "127.0.0.1");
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
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
