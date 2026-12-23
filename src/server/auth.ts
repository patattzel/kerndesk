import { createHash, hkdfSync } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Router } from "express";
import type { Request, Response } from "express";
import { jwtVerify, SignJWT } from "jose";
import * as oidc from "openid-client";
import type { ApiTokenStore, TokenScope } from "./tokens.js";

export type Session = { storageId: string; name: string; sso: boolean };
export const localSession: Session = { storageId: "local", name: "Local profile", sso: false };

export type AuthContext = {
  session: Session;
  authKind: "session" | "token";
  tokenScope?: TokenScope;
  tokenId?: string;
};

export type AuthConfig = { origin: URL; issuer: URL; clientId: string; secret: string };

export function cloudronConfig(env: NodeJS.ProcessEnv): AuthConfig | null {
  const { CLOUDRON_APP_ORIGIN: origin, CLOUDRON_OIDC_ISSUER: issuer,
    CLOUDRON_OIDC_CLIENT_ID: clientId, CLOUDRON_OIDC_CLIENT_SECRET: secret } = env;
  if (!origin && !issuer && !clientId && !secret) return null;
  if (!origin || !issuer || !clientId || !secret) throw new Error("Cloudron OIDC configuration is incomplete.");
  const app = new URL(origin);
  const provider = new URL(issuer);
  if (app.protocol !== "https:" || provider.protocol !== "https:" || app.href !== app.origin + "/") {
    throw new Error("Cloudron OIDC requires an HTTPS app origin and issuer.");
  }
  return { origin: app, issuer: provider, clientId, secret };
}

const transactionCookie = "__Host-kerndesk-oidc";
const sessionCookie = "__Host-kerndesk-session";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

function cookie(req: Pick<IncomingMessage, "headers">, name: string): string | undefined {
  return req.headers.cookie?.split(/;\s*/).find(field => field.startsWith(name + "="))?.slice(name.length + 1);
}

function parseBearerHeader(authHeader: string | string[] | undefined): { present: boolean; token: string | null } {
  if (authHeader === undefined) return { present: false, token: null };
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!raw || !raw.trim()) return { present: false, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return { present: true, token: match ? match[1] : null };
}

const SESSION_TTL_SECONDS = 8 * 3600;
const SESSION_REFRESH_THRESHOLD_SECONDS = 4 * 3600;

export function createAuth(config: AuthConfig | null, localMode: boolean, tokens?: ApiTokenStore | null) {
  const router = Router();
  if (!config && !localMode) throw new Error("Configure Cloudron OIDC or explicitly enable KERNDESK_LOCAL=1.");

  function authenticateBearer(req: Pick<IncomingMessage, "headers">): AuthContext | null | "none" {
    const bearer = parseBearerHeader(req.headers.authorization);
    if (!bearer.present) return "none";
    if (!bearer.token || !tokens) return null;
    const verified = tokens.verifyBearer(bearer.token);
    if (!verified) return null;
    return {
      session: {
        storageId: verified.storageId,
        name: verified.displayName,
        sso: Boolean(config),
      },
      authKind: "token",
      tokenScope: verified.scope,
      tokenId: verified.tokenId,
    };
  }

  if (!config) {
    const authenticate = async (req: Pick<IncomingMessage, "headers">): Promise<AuthContext | null> => {
      const bearer = authenticateBearer(req);
      if (bearer !== "none") return bearer;
      return { session: localSession, authKind: "session" };
    };
    const readSession = async (req: Pick<IncomingMessage, "headers">): Promise<Session | null> =>
      (await authenticate(req))?.session ?? null;

    router.get("/api/session", async (req, res) => {
      res.set("Cache-Control", "no-store");
      const session = await readSession(req);
      if (!session) return res.sendStatus(401);
      return res.json(session);
    });
    return {
      router,
      authenticate,
      readSession,
      refreshSession: async (_req: Request, _res: Response) => {},
    };
  }

  const { origin, issuer, clientId, secret } = config;
  const key = new Uint8Array(hkdfSync("sha256", secret, origin.origin, "kerndesk-cookie-v1", 32));
  const redirectUri = new URL("/auth/callback", origin);
  let discovering: Promise<oidc.Configuration> | undefined;
  const discover = () => discovering ??= oidc.discovery(issuer, clientId, secret, undefined, {
    execute: [oidc.enableNonRepudiationChecks],
  }).then(configuration => {
    configuration.timeout = 15;
    return configuration;
  }).catch(error => {
    discovering = undefined;
    throw error;
  });

  function sign(audience: string, fields: Record<string, string>, expiresIn: string) {
    return new SignJWT(fields).setProtectedHeader({ alg: "HS256" }).setIssuer(origin.origin)
      .setAudience(audience).setIssuedAt().setExpirationTime(expiresIn).sign(key);
  }

  async function verify(req: Pick<IncomingMessage, "headers">, audience: string, name: string) {
    const value = cookie(req, name);
    if (!value) return null;
    try {
      const { payload } = await jwtVerify(value, key, { algorithms: ["HS256"], issuer: origin.origin, audience });
      return payload;
    } catch {
      return null;
    }
  }

  async function authenticate(req: Pick<IncomingMessage, "headers">): Promise<AuthContext | null> {
    const bearer = authenticateBearer(req);
    if (bearer !== "none") return bearer;
    const payload = await verify(req, "session", sessionCookie);
    if (typeof payload?.storageId !== "string" || typeof payload?.name !== "string") return null;
    return {
      session: { storageId: payload.storageId, name: payload.name, sso: true },
      authKind: "session",
    };
  }

  async function readSession(req: Pick<IncomingMessage, "headers">): Promise<Session | null> {
    return (await authenticate(req))?.session ?? null;
  }

  async function refreshSession(req: Request, res: Response): Promise<void> {
    if (parseBearerHeader(req.headers.authorization).present) return;
    const payload = await verify(req, "session", sessionCookie);
    if (typeof payload?.storageId !== "string" || typeof payload?.name !== "string" || typeof payload.exp !== "number") return;
    const remaining = payload.exp - Math.floor(Date.now() / 1000);
    if (remaining > SESSION_REFRESH_THRESHOLD_SECONDS) return;
    res.cookie(
      sessionCookie,
      await sign("session", { storageId: payload.storageId, name: payload.name }, `${SESSION_TTL_SECONDS}s`),
      { ...cookieOptions, maxAge: SESSION_TTL_SECONDS * 1000 }
    );
  }

  router.get("/api/session", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const session = await readSession(req);
    if (!session) return res.sendStatus(401);
    await refreshSession(req, res);
    return res.json(session);
  });

  router.use("/auth", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    next();
  });

  router.get("/auth/login", async (_req, res) => {
    const configuration = await discover();
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const location = oidc.buildAuthorizationUrl(configuration, {
      redirect_uri: redirectUri.href,
      scope: "openid profile",
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      nonce,
    });
    res.cookie(transactionCookie, await sign("login", { verifier, state, nonce }, "10m"),
      { ...cookieOptions, maxAge: 600_000 });
    res.redirect(location.href);
  });

  router.get("/auth/callback", async (req: Request, res: Response) => {
    const login = await verify(req, "login", transactionCookie);
    res.clearCookie(transactionCookie, cookieOptions);
    if (typeof login?.verifier !== "string" || typeof login.state !== "string" || typeof login.nonce !== "string") {
      return res.status(400).send("The sign-in request expired. Return to KernDesk and try again.");
    }
    try {
      const callback = new URL(redirectUri);
      callback.search = new URL(req.originalUrl, origin).search;
      const tokens = await oidc.authorizationCodeGrant(await discover(), callback, {
        pkceCodeVerifier: login.verifier, expectedState: login.state, expectedNonce: login.nonce, idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims?.sub) return res.sendStatus(401);
      const storageId = createHash("sha256").update(JSON.stringify([claims.iss, claims.sub])).digest("hex");
      const label = [claims.preferred_username, claims.name].find(value => typeof value === "string" && value.trim());
      const name = typeof label === "string" ? label.slice(0, 100) : "Cloudron user";
      res.cookie(
        sessionCookie,
        await sign("session", { storageId, name }, `${SESSION_TTL_SECONDS}s`),
        { ...cookieOptions, maxAge: SESSION_TTL_SECONDS * 1000 }
      );
      return res.redirect("/");
    } catch {
      return res.status(401).send("Cloudron sign-in could not be verified.");
    }
  });

  router.post("/auth/logout", (req, res) => {
    if (req.headers.origin !== origin.origin) return res.sendStatus(403);
    res.clearCookie(sessionCookie, cookieOptions).redirect(303, "/");
  });

  return { router, authenticate, readSession, refreshSession };
}
