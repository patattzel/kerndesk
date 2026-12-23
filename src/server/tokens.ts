import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export type TokenScope = "read" | "exec" | "full";

export interface ApiTokenSummary {
  id: string;
  name: string;
  prefix: string;
  scope: TokenScope;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

interface ApiTokenRecord {
  id: string;
  storageId: string;
  displayName: string;
  name: string;
  prefix: string;
  hash: string;
  scope: TokenScope;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

interface TokenStoreFile {
  version: 1;
  tokens: ApiTokenRecord[];
}

export const TOKEN_PREFIX = "kdk_";
export const MAX_TOKENS_PER_USER = 20;
const LAST_USED_PERSIST_INTERVAL_MS = 60_000;

const SCOPE_RANK: Record<TokenScope, number> = {
  read: 1,
  exec: 2,
  full: 3,
};

export function isValidTokenScope(value: unknown): value is TokenScope {
  return value === "read" || value === "exec" || value === "full";
}

export function hasTokenScope(have: TokenScope | undefined, required: TokenScope): boolean {
  if (!have) return false;
  return SCOPE_RANK[have] >= SCOPE_RANK[required];
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function toSummary(rec: ApiTokenRecord): ApiTokenSummary {
  return {
    id: rec.id,
    name: rec.name,
    prefix: rec.prefix,
    scope: rec.scope,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    lastUsedAt: rec.lastUsedAt,
  };
}

export class ApiTokenStore {
  private readonly filePath: string;
  private readonly byId = new Map<string, ApiTokenRecord>();
  private readonly byHash = new Map<string, ApiTokenRecord>();
  private readonly lastPersistedUseMs = new Map<string, number>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(path.resolve(dataDir), "tokens.json");
    this.loadSync();
  }

  private loadSync(): void {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<TokenStoreFile>;
      if (!Array.isArray(parsed.tokens)) return;
      const now = Date.now();
      for (const t of parsed.tokens) {
        if (
          !t ||
          typeof t.id !== "string" ||
          typeof t.storageId !== "string" ||
          !t.storageId ||
          typeof t.hash !== "string" ||
          t.hash.length !== 64 ||
          !isValidTokenScope(t.scope)
        ) {
          continue;
        }
        if (t.expiresAt && Date.parse(t.expiresAt) <= now) continue;
        const rec: ApiTokenRecord = {
          id: t.id,
          storageId: t.storageId,
          displayName:
            typeof t.displayName === "string" && t.displayName.trim()
              ? t.displayName.slice(0, 100)
              : "KernDesk user",
          name: typeof t.name === "string" && t.name.trim() ? t.name.slice(0, 64) : "API Token",
          prefix: typeof t.prefix === "string" ? t.prefix : TOKEN_PREFIX,
          hash: t.hash,
          scope: t.scope,
          createdAt: typeof t.createdAt === "string" ? t.createdAt : new Date().toISOString(),
          expiresAt: typeof t.expiresAt === "string" ? t.expiresAt : null,
          lastUsedAt: typeof t.lastUsedAt === "string" ? t.lastUsedAt : null,
        };
        this.byId.set(rec.id, rec);
        this.byHash.set(rec.hash, rec);
      }
    } catch {
      // No tokens file yet
    }
  }

  private pruneExpired(): boolean {
    const now = Date.now();
    let changed = false;
    for (const rec of [...this.byId.values()]) {
      if (rec.expiresAt && Date.parse(rec.expiresAt) <= now) {
        this.byId.delete(rec.id);
        this.byHash.delete(rec.hash);
        this.lastPersistedUseMs.delete(rec.id);
        changed = true;
      }
    }
    return changed;
  }

  private async persist(): Promise<void> {
    const payload: TokenStoreFile = {
      version: 1,
      tokens: [...this.byId.values()],
    };
    const json = JSON.stringify(payload, null, 2) + "\n";
    const op = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await fsp.mkdir(path.dirname(this.filePath), { recursive: true }).catch(() => {});
        const tmp = `${this.filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
        try {
          await fsp.writeFile(tmp, json, { encoding: "utf8", mode: 0o600 });
          await fsp.chmod(tmp, 0o600).catch(() => {});
          await fsp.rename(tmp, this.filePath);
        } catch (err) {
          await fsp.unlink(tmp).catch(() => {});
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === "EACCES" || code === "EPERM") {
            // In Cloudron production, `/app/data` is `0755 root:root` (protecting `users.json`),
            // while `/app/data/tokens.json` is pre-created `0600 cloudron:cloudron`.
            await fsp.writeFile(this.filePath, json, { encoding: "utf8", mode: 0o600 });
            await fsp.chmod(this.filePath, 0o600).catch(() => {});
            return;
          }
          throw err;
        }
      });
    this.writeQueue = op;
    await op;
  }

  listForUser(storageId: string): ApiTokenSummary[] {
    if (this.pruneExpired()) {
      void this.persist().catch(() => {});
    }
    return [...this.byId.values()]
      .filter(t => t.storageId === storageId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(toSummary);
  }

  async createToken(
    owner: { storageId: string; displayName: string },
    params: { name: string; scope: TokenScope; ttlDays?: number | null },
  ): Promise<{ token: string; summary: ApiTokenSummary }> {
    this.pruneExpired();
    const existing = this.listForUser(owner.storageId);
    if (existing.length >= MAX_TOKENS_PER_USER) {
      throw new Error(`Maximum ${MAX_TOKENS_PER_USER} API tokens per user.`);
    }

    const cleanName = typeof params.name === "string" ? params.name.trim().slice(0, 64) : "";
    if (!cleanName) {
      throw new Error("Token name is required.");
    }
    if (!isValidTokenScope(params.scope)) {
      throw new Error("Invalid scope (must be 'read', 'exec', or 'full').");
    }

    const now = Date.now();
    let expiresAt: string | null = null;
    if (typeof params.ttlDays === "number" && Number.isFinite(params.ttlDays) && params.ttlDays > 0) {
      const clampedDays = Math.min(3650, params.ttlDays);
      expiresAt = new Date(now + clampedDays * 86_400_000).toISOString();
    }

    const plaintext = `${TOKEN_PREFIX}${crypto.randomBytes(24).toString("base64url")}`;
    const hash = sha256Hex(plaintext);
    const id = `tok_${crypto.randomBytes(6).toString("hex")}`;
    const rec: ApiTokenRecord = {
      id,
      storageId: owner.storageId,
      displayName: owner.displayName.trim().slice(0, 100) || "KernDesk user",
      name: cleanName,
      prefix: plaintext.slice(0, 12),
      hash,
      scope: params.scope,
      createdAt: new Date(now).toISOString(),
      expiresAt,
      lastUsedAt: null,
    };

    this.byId.set(rec.id, rec);
    this.byHash.set(rec.hash, rec);
    await this.persist();
    return { token: plaintext, summary: toSummary(rec) };
  }

  async revokeToken(storageId: string, tokenId: string): Promise<boolean> {
    const rec = this.byId.get(tokenId);
    if (!rec || rec.storageId !== storageId) return false;
    this.byId.delete(rec.id);
    this.byHash.delete(rec.hash);
    this.lastPersistedUseMs.delete(rec.id);
    await this.persist();
    return true;
  }

  verifyBearer(
    plaintext: string,
  ): { storageId: string; displayName: string; scope: TokenScope; tokenId: string } | null {
    if (!plaintext.startsWith(TOKEN_PREFIX) || plaintext.length < 24 || plaintext.length > 128) {
      return null;
    }
    const candidateHash = sha256Hex(plaintext);
    const rec = this.byHash.get(candidateHash);
    if (!rec) return null;

    const a = Buffer.from(candidateHash, "hex");
    const b = Buffer.from(rec.hash, "hex");
    if (a.byteLength !== b.byteLength || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    const now = Date.now();
    if (rec.expiresAt && Date.parse(rec.expiresAt) <= now) {
      this.byId.delete(rec.id);
      this.byHash.delete(rec.hash);
      this.lastPersistedUseMs.delete(rec.id);
      void this.persist().catch(() => {});
      return null;
    }

    rec.lastUsedAt = new Date(now).toISOString();
    const prevPersist = this.lastPersistedUseMs.get(rec.id) ?? 0;
    if (now - prevPersist >= LAST_USED_PERSIST_INTERVAL_MS) {
      this.lastPersistedUseMs.set(rec.id, now);
      void this.persist().catch(() => {});
    }

    return {
      storageId: rec.storageId,
      displayName: rec.displayName,
      scope: rec.scope,
      tokenId: rec.id,
    };
  }
}
