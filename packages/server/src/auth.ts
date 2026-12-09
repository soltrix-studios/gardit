import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { AuthError } from "gardit";

export type KeyRole = "agent" | "admin";

export interface ApiKeyRecord {
  readonly id: string;
  readonly role: KeyRole;
  readonly label: string;
  /** Required for `agent` keys; enforced server-side on every /v1/authorize call. */
  readonly agentId?: string;
  readonly keyHash: string;
  readonly prefix: string;
  readonly createdAtMs: number;
  readonly revokedAtMs?: number;
}

export interface AuthPrincipal {
  readonly kind: "api_key" | "ui_cookie";
  readonly role: KeyRole;
  readonly actorId: string;
  readonly agentId?: string;
}

function hmacHex(secret: string, value: string): string {
  return createHmac("sha256", secret).update(value).digest("hex");
}

export function safeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    // Compare against dummy equal-length buffer to avoid timing leak on length mismatch
    const dummy = Buffer.alloc(bufA.length);
    timingSafeEqual(bufA, dummy);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export const SESSION_COOKIE_NAME = "gardit_session";
export const CSRF_COOKIE_NAME = "gardit_csrf";

export class AuthManager {
  private readonly keyPepper: string;
  private readonly cookieSecret: string;
  private readonly adminPassword: string;
  private readonly keys = new Map<string, ApiKeyRecord>();
  private readonly hashToId = new Map<string, string>();

  constructor(opts: {
    keyPepper?: string;
    cookieSecret?: string;
    adminPassword: string;
  }) {
    this.keyPepper = opts.keyPepper ?? randomBytes(32).toString("hex");
    this.cookieSecret = opts.cookieSecret ?? randomBytes(32).toString("hex");
    this.adminPassword = opts.adminPassword;
  }

  mintApiKey(params: {
    role: KeyRole;
    label: string;
    agentId?: string;
  }): { rawKey: string; record: Omit<ApiKeyRecord, "keyHash">; fullRecord: ApiKeyRecord } {
    if (params.role === "agent" && (!params.agentId || !params.agentId.trim())) {
      throw new AuthError(
        "AUTH_AGENT_MISMATCH",
        "Cannot mint an agent API key without a bound agentId.",
        { hint: "Pass agentId (e.g. 'billing-bot') when minting a grdt_agent_* key." },
      );
    }

    const token = randomBytes(24).toString("hex");
    const rawKey = params.role === "agent" ? `grdt_agent_${token}` : `grdt_admin_${token}`;
    const keyHash = hmacHex(this.keyPepper, rawKey);
    const id = `key_${randomBytes(8).toString("hex")}`;

    const full: ApiKeyRecord = {
      id,
      role: params.role,
      label: params.label.trim() || `${params.role}-key`,
      ...(params.agentId ? { agentId: params.agentId.trim() } : {}),
      keyHash,
      prefix: rawKey.slice(0, 18) + "...",
      createdAtMs: Date.now(),
    };

    this.keys.set(id, full);
    this.hashToId.set(keyHash, id);

    const { keyHash: _omit, ...safeRecord } = full;
    void _omit;
    return { rawKey, record: safeRecord, fullRecord: full };
  }

  /** Hydrate a persisted API key record (e.g., from Postgres or Redis on startup). */
  loadPersistedKey(record: ApiKeyRecord): void {
    const existingId = this.hashToId.get(record.keyHash);
    if (existingId && existingId !== record.id) {
      this.keys.delete(existingId);
    }
    this.keys.set(record.id, record);
    this.hashToId.set(record.keyHash, record.id);
  }

  /** Register a pre-known raw key (useful for bootstrap/test config). */
  registerKnownKey(rawKey: string, params: { role: KeyRole; label: string; agentId?: string }): void {
    const keyHash = hmacHex(this.keyPepper, rawKey);
    if (this.hashToId.has(keyHash)) return;
    const id = `key_${randomBytes(8).toString("hex")}`;
    const full: ApiKeyRecord = {
      id,
      role: params.role,
      label: params.label,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      keyHash,
      prefix: rawKey.slice(0, 18) + "...",
      createdAtMs: Date.now(),
    };
    this.keys.set(id, full);
    this.hashToId.set(keyHash, id);
  }

  revokeKey(id: string, revokedAtMs = Date.now()): number | null {
    const rec = this.keys.get(id);
    if (!rec || rec.revokedAtMs !== undefined) return null;
    this.keys.set(id, { ...rec, revokedAtMs });
    return revokedAtMs;
  }

  listKeys(): Array<Omit<ApiKeyRecord, "keyHash">> {
    return Array.from(this.keys.values()).map(({ keyHash: _omit, ...rest }) => {
      void _omit;
      return rest;
    });
  }

  verifyAdminPassword(password: string): boolean {
    return safeEqualStr(password, this.adminPassword);
  }

  issueSessionCookies(ttlSec = 28_800): { sessionValue: string; csrfValue: string; ttlSec: number } {
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const sid = randomBytes(16).toString("hex");
    const payload = Buffer.from(JSON.stringify({ sub: "admin", sid, exp }), "utf8").toString("base64url");
    const sig = hmacHex(this.cookieSecret, payload);
    const csrfValue = randomBytes(16).toString("hex");
    return {
      sessionValue: `${payload}.${sig}`,
      csrfValue,
      ttlSec,
    };
  }

  authenticate(req: IncomingMessage): AuthPrincipal {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const rawKey = authHeader.slice(7).trim();
      if (!rawKey) {
        throw new AuthError("AUTH_INVALID_KEY", "Bearer token is empty.");
      }
      const candidateHash = hmacHex(this.keyPepper, rawKey);
      const keyId = this.hashToId.get(candidateHash);
      if (!keyId) {
        throw new AuthError("AUTH_INVALID_KEY", "Invalid API key.");
      }
      const rec = this.keys.get(keyId);
      if (!rec || rec.revokedAtMs !== undefined || !safeEqualStr(rec.keyHash, candidateHash)) {
        throw new AuthError("AUTH_INVALID_KEY", "API key has been revoked or is invalid.");
      }
      return {
        kind: "api_key",
        role: rec.role,
        actorId: rec.role === "agent" ? `agent:${rec.agentId}` : `admin_key:${rec.id}`,
        agentId: rec.agentId,
      };
    }

    // Fallback to HttpOnly session cookie (Web UI)
    const cookies = parseCookies(req.headers.cookie);
    const rawSession = cookies[SESSION_COOKIE_NAME];
    if (rawSession) {
      const dot = rawSession.indexOf(".");
      if (dot > 0) {
        const payload = rawSession.slice(0, dot);
        const sig = rawSession.slice(dot + 1);
        const expectedSig = hmacHex(this.cookieSecret, payload);
        if (safeEqualStr(sig, expectedSig)) {
          try {
            const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
              sub?: string;
              exp?: number;
            };
            if (parsed.exp && parsed.exp > Math.floor(Date.now() / 1000)) {
              // Enforce CSRF on mutating UI requests
              const method = (req.method ?? "GET").toUpperCase();
              if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
                const csrfCookie = cookies[CSRF_COOKIE_NAME] ?? "";
                const csrfHeader = String(req.headers["x-gardit-csrf"] ?? "");
                if (!csrfCookie || !csrfHeader || !safeEqualStr(csrfCookie, csrfHeader)) {
                  throw new AuthError(
                    "AUTH_INSUFFICIENT_SCOPE",
                    "Missing or mismatched X-Gardit-CSRF header on cookie-authenticated mutation.",
                    { hint: "Include the gardit_csrf cookie value in the X-Gardit-CSRF header." },
                  );
                }
              }
              return {
                kind: "ui_cookie",
                role: "admin",
                actorId: `ui:${parsed.sub ?? "admin"}`,
              };
            }
          } catch (err) {
            if (err instanceof AuthError) throw err;
          }
        }
      }
    }

    throw new AuthError(
      "AUTH_INVALID_KEY",
      "Authentication required: missing valid Bearer API key or Control Plane UI session.",
    );
  }
}
