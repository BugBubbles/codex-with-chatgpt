import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { readJsonIfExists, stateSubdir, writeSecureJson } from "../config/paths.js";

export const WORKSPACE_SCOPES = [
  "workspace.read",
  "workspace.search",
  "git.read",
  "execution.read",
  "execution.write",
  "offline_access",
] as const;

export const LOCAL_MCP_SCOPES = [
  "mcp.tools",
  "offline_access",
] as const;

export const SUPPORTED_SCOPES = [
  "workspace.read",
  "workspace.search",
  "git.read",
  "execution.read",
  "execution.write",
  "mcp.tools",
  "offline_access",
] as const;

export type Scope = (typeof SUPPORTED_SCOPES)[number];

export interface ClientRegistration {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
  createdAt: string;
}

export interface AuthorizationCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  workspaceId: string;
  pairingSessionId: string;
  resource?: string;
  expiresAt: number;
}

export interface TokenRecord {
  hash: string;
  kind: "access" | "refresh";
  clientId: string;
  workspaceId: string;
  scopes: string[];
  resource?: string;
  issuedAt: number;
  /** null means the token remains valid until explicitly revoked. */
  expiresAt: number | null;
  revoked: boolean;
}

interface PersistedAuthState {
  clients: ClientRegistration[];
  tokens: TokenRecord[];
}

export type VerifyTokenResult =
  | { ok: true; record: TokenRecord }
  | { ok: false; reason: "unknown" | "expired" | "revoked" | "wrong_kind" };

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;

function isUnexpired(token: TokenRecord, now: number): boolean {
  return token.expiresAt === null || token.expiresAt > now;
}

function sha256hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function newToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

export function base64UrlSha256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** Constant-time string comparison for equal-length inputs. */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Parse and validate an OAuth `scope` parameter against an allowed scope list.
 * Returns null if any requested scope is unsupported.
 */
export function resolveScopes(
  requested: string | undefined,
  allowedScopes: readonly string[] = SUPPORTED_SCOPES
): string[] | null {
  const asked = requested?.split(/[\s+]+/).filter(Boolean) ?? [];
  if (asked.length === 0) return [...allowedScopes];
  const allowed = new Set(allowedScopes);
  if (asked.some((scope) => !allowed.has(scope))) return null;
  return [...new Set(asked)];
}

export class AuthStore {
  private clients = new Map<string, ClientRegistration>();
  private tokens = new Map<string, TokenRecord>();
  private authCodes = new Map<string, AuthorizationCodeRecord>();
  private readonly file: string;
  /** Non-expiring by default unless a finite TTL is configured. */
  private readonly accessTokenTtlMs: number | null;

  constructor(
    readonly workspaceId: string,
    opts: { file?: string; accessTokenTtlMs?: number | null } = {}
  ) {
    this.accessTokenTtlMs = opts.accessTokenTtlMs ?? null;
    this.file = opts.file ?? path.join(stateSubdir("auth"), `${workspaceId}.json`);
    this.load();
  }

  private load(): void {
    const data = readJsonIfExists<PersistedAuthState>(this.file);
    if (!data) return;
    const now = Date.now();
    for (const client of data.clients ?? []) this.clients.set(client.clientId, client);
    for (const token of data.tokens ?? []) {
      if (!token.revoked && isUnexpired(token, now)) this.tokens.set(token.hash, token);
    }
  }

  private save(): void {
    const now = Date.now();
    const state: PersistedAuthState = {
      clients: [...this.clients.values()],
      tokens: [...this.tokens.values()].filter((t) => !t.revoked && isUnexpired(t, now)),
    };
    writeSecureJson(this.file, state);
  }

  // ---- Dynamic Client Registration -------------------------------------

  registerClient(input: { clientName?: string; redirectUris: string[] }): ClientRegistration {
    const client: ClientRegistration = {
      clientId: `c2c_client_${randomBytes(12).toString("base64url")}`,
      clientName: input.clientName,
      redirectUris: input.redirectUris,
      createdAt: new Date().toISOString(),
    };
    this.clients.set(client.clientId, client);
    this.save();
    return client;
  }

  getClient(clientId: string): ClientRegistration | undefined {
    return this.clients.get(clientId);
  }

  // ---- Authorization codes ----------------------------------------------

  createAuthorizationCode(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    scopes: string[];
    pairingSessionId: string;
    resource?: string;
  }): string {
    const code = newToken("c2c_ac");
    this.authCodes.set(code, {
      code,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      scopes: input.scopes,
      workspaceId: this.workspaceId,
      pairingSessionId: input.pairingSessionId,
      resource: input.resource,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });
    return code;
  }

  /** One-time consumption of an authorization code. */
  consumeAuthorizationCode(code: string): AuthorizationCodeRecord | null {
    const record = this.authCodes.get(code);
    if (!record) return null;
    this.authCodes.delete(code);
    return Date.now() > record.expiresAt ? null : record;
  }

  // ---- Tokens -------------------------------------------------------------

  issueTokens(input: {
    clientId: string;
    scopes: string[];
    workspaceId?: string;
    resource?: string;
    accessTtlMs?: number | null;
  }): { accessToken: string; refreshToken: string | null; expiresIn: number | null; scopes: string[] } {
    const now = Date.now();
    const workspaceId = input.workspaceId ?? this.workspaceId;
    const accessTtl = input.accessTtlMs === undefined ? this.accessTokenTtlMs : input.accessTtlMs;
    const expiresAt = accessTtl === null ? null : now + accessTtl;

    const addToken = (kind: "access" | "refresh", prefix: string): string => {
      const value = newToken(prefix);
      const hash = sha256hex(value);
      this.tokens.set(hash, {
        hash,
        kind,
        clientId: input.clientId,
        workspaceId,
        scopes: input.scopes,
        ...(input.resource ? { resource: input.resource } : {}),
        issuedAt: now,
        expiresAt,
        revoked: false,
      });
      return value;
    };

    const accessToken = addToken("access", "c2c_at");
    const refreshToken = input.scopes.includes("offline_access") ? addToken("refresh", "c2c_rt") : null;
    this.save();
    return {
      accessToken,
      refreshToken,
      expiresIn: accessTtl === null ? null : Math.floor(accessTtl / 1000),
      scopes: input.scopes,
    };
  }

  verifyAccessToken(token: string): VerifyTokenResult {
    const record = this.tokens.get(sha256hex(token));
    if (!record) return { ok: false, reason: "unknown" };
    if (record.kind !== "access") return { ok: false, reason: "wrong_kind" };
    if (record.revoked) return { ok: false, reason: "revoked" };
    if (!isUnexpired(record, Date.now())) return { ok: false, reason: "expired" };
    return { ok: true, record };
  }

  /** Refresh-token rotation: old refresh token is revoked, a new pair is issued. */
  refresh(
    refreshToken: string,
    clientId: string
  ): { ok: true; tokens: ReturnType<AuthStore["issueTokens"]> } | { ok: false; reason: string } {
    const record = this.tokens.get(sha256hex(refreshToken));
    if (!record || record.kind !== "refresh" || record.revoked || !isUnexpired(record, Date.now())) {
      return { ok: false, reason: "invalid_grant" };
    }
    if (record.clientId !== clientId) return { ok: false, reason: "invalid_client" };
    record.revoked = true;
    this.tokens.delete(record.hash);
    const tokens = this.issueTokens({
      clientId,
      scopes: record.scopes,
      workspaceId: record.workspaceId,
      resource: record.resource,
    });
    return { ok: true, tokens };
  }

  revokeToken(token: string): boolean {
    const record = this.tokens.get(sha256hex(token));
    if (!record) return false;
    record.revoked = true;
    this.tokens.delete(record.hash);
    this.save();
    return true;
  }

  /** Used by `c2c unpair`: revoke everything for this workspace. */
  revokeAll(): number {
    const count = this.tokens.size;
    this.tokens.clear();
    this.authCodes.clear();
    this.save();
    return count;
  }

  tokenCount(): number {
    return this.tokens.size;
  }
}
