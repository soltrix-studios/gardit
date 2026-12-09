import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  amount,
  ApprovalRequiredError,
  AuthError,
  createGardit,
  FactBindingError,
  GarditError,
  MemoryStore,
  serializeMicroMoney,
  StoreUnavailableError,
  usd,
  verifyReceiptChain,
  type ActionIntent,
  type GarditConfig,
  type GarditEngine,
  type MicroMoney,
  type StoreAdapter,
} from "gardit";
import { AuthManager, CSRF_COOKIE_NAME, safeEqualStr, SESSION_COOKIE_NAME, type AuthPrincipal } from "./auth.js";
import { ServerMetricsCollector } from "./metrics.js";
import {
  deserializeLimits,
  MemoryControlPlaneStateStore,
  serializeLimits,
  type ControlPlaneStateStore,
} from "./state-store.js";
import { renderDashboardHtml } from "./ui.js";
import { WebhookDispatcher, type WebhookTargetConfig } from "./webhooks.js";

export interface GarditServerOptions {
  readonly store?: StoreAdapter;
  readonly stateStore?: ControlPlaneStateStore;
  readonly adminPassword: string;
  readonly keyPepper?: string;
  readonly cookieSecret?: string;
  readonly secureCookies?: boolean;
  readonly metricsToken?: string;
  readonly webhooks?: readonly WebhookTargetConfig[];
  readonly webhookAllowInsecure?: boolean;
  readonly webhookRetryDelaysMs?: readonly number[];
  readonly webhookTimeoutMs?: number;
  readonly webhookFetch?: typeof globalThis.fetch;
  readonly signingKeyPem?: string;
  readonly publicKeyPem?: string;
  readonly limits?: GarditConfig["limits"];
  readonly factBinding?: GarditConfig["factBinding"];
  readonly approval?: GarditConfig["approval"];
  readonly bootstrapAgentKeys?: ReadonlyArray<{ rawKey: string; label: string; agentId: string }>;
  readonly bootstrapAdminKeys?: ReadonlyArray<{ rawKey: string; label: string }>;
}

export interface GarditServerInstance {
  readonly server: Server;
  readonly engine: GarditEngine;
  readonly auth: AuthManager;
  readonly webhooks: WebhookDispatcher;
  init(): Promise<void>;
  listen(port?: number, host?: string): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string | string[]>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > 1_048_576) {
      throw new GarditError("INTERNAL_GUARD_ERROR", "Request body exceeds 1MB limit.", {
        hint: "Reduce request payload size.",
      });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new FactBindingError("CHECK_01_POSITIVE_BOUNDS", "Request body is not valid JSON.", {
      hint: "Send a valid application/json object.",
    });
  }
}

function parseSerializedMoney(input: unknown, label = "amount"): MicroMoney {
  if (!input || typeof input !== "object") {
    throw new FactBindingError("CHECK_01_POSITIVE_BOUNDS", `Missing or invalid ${label} object.`);
  }
  const obj = input as Record<string, unknown>;
  const currency = typeof obj.currency === "string" ? obj.currency : "USD";
  if (obj.microAmount !== undefined) {
    return amount(String(obj.microAmount), { currency, decimals: 6 });
  }
  if (typeof obj.formatted === "string" && currency === "USD") {
    return usd(obj.formatted);
  }
  throw new FactBindingError(
    "CHECK_01_POSITIVE_BOUNDS",
    `${label} must include microAmount (base-10 string) and currency.`,
  );
}

function statusCodeForError(err: GarditError): number {
  switch (err.code) {
    case "APPROVAL_REQUIRED":
      return 202;
    case "AUTH_INVALID_KEY":
      return 401;
    case "AUTH_INSUFFICIENT_SCOPE":
    case "AUTH_AGENT_MISMATCH":
    case "KILL_SWITCH_ACTIVE":
    case "APPROVAL_REJECTED":
    case "APPROVAL_AGENT_MISMATCH":
    case "APPROVAL_INTENT_MISMATCH":
      return 403;
    case "APPROVAL_NOT_FOUND":
      return 404;
    case "APPROVAL_EXPIRED":
      return 410;
    case "IDEMPOTENCY_IN_FLIGHT":
    case "IDEMPOTENCY_CONFLICT":
    case "IDEMPOTENCY_REPLAY":
    case "IDEMPOTENCY_AMBIGUOUS":
    case "APPROVAL_ALREADY_CONSUMED":
    case "APPROVAL_PENDING":
      return 409;
    case "BUDGET_EXCEEDED":
    case "VELOCITY_EXCEEDED":
      return 429;
    case "STORE_UNAVAILABLE":
      return 503;
    default:
      return 400;
  }
}

function sendError(res: ServerResponse, err: unknown, metrics?: ServerMetricsCollector): void {
  if (err instanceof StoreUnavailableError) {
    metrics?.recordStoreError();
  }
  if (err instanceof GarditError) {
    sendJson(res, statusCodeForError(err), { error: err.toJSON() });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  sendJson(res, 500, {
    error: {
      code: "INTERNAL_GUARD_ERROR",
      message,
      hint: "Unexpected internal error inside gardit-server. Check server stderr logs.",
    },
  });
}

function requireAdmin(principal: AuthPrincipal): void {
  if (principal.role !== "admin") {
    throw new AuthError(
      "AUTH_INSUFFICIENT_SCOPE",
      `Principal "${principal.actorId}" (role=${principal.role}) cannot access admin routes.`,
      {
        hint: "Agent keys (grdt_agent_*) are strictly restricted to authorize/settle/release/ambiguous. Use a grdt_admin_* key or Control Plane UI session.",
      },
    );
  }
}

export function createGarditServer(options: GarditServerOptions): GarditServerInstance {
  const store = options.store ?? new MemoryStore();
  const stateStore = options.stateStore ?? new MemoryControlPlaneStateStore();
  const metrics = new ServerMetricsCollector();
  const webhooks = new WebhookDispatcher({
    targets: options.webhooks ?? [],
    allowInsecure: options.webhookAllowInsecure,
    retryDelaysMs: options.webhookRetryDelaysMs,
    timeoutMs: options.webhookTimeoutMs,
    fetchFn: options.webhookFetch,
    onDelivery: (status) => {
      metrics.recordWebhookDelivery(status);
    },
  });

  const engine = createGardit({
    store,
    limits: options.limits ?? { buckets: [] },
    factBinding: options.factBinding,
    approval: options.approval,
    receipts: options.signingKeyPem ? { signingKeyPem: options.signingKeyPem } : undefined,
    onDecision: async (receipt) => {
      metrics.recordReceipt(receipt);
      if (receipt.decision === "AMBIGUOUS") {
        webhooks.enqueue("receipt.ambiguous", {
          receiptId: receipt.receiptId,
          action: receipt.action,
          rail: receipt.rail,
          idempotencyKey: receipt.idempotencyKey,
          intentHash: receipt.intentHash,
          currency: receipt.currency,
          reservedMicro: receipt.reservedMicro,
          dimensions: receipt.dimensions,
          reason: receipt.reason,
        });
      }
      try {
        await stateStore.appendReceipt(receipt);
      } catch (err) {
        metrics.recordStoreError();
        console.error(
          `[gardit-server] Failed to persist receipt "${receipt.receiptId}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  });

  const auth = new AuthManager({
    keyPepper: options.keyPepper,
    cookieSecret: options.cookieSecret,
    adminPassword: options.adminPassword,
  });

  for (const k of options.bootstrapAgentKeys ?? []) {
    auth.registerKnownKey(k.rawKey, { role: "agent", label: k.label, agentId: k.agentId });
  }
  for (const k of options.bootstrapAdminKeys ?? []) {
    auth.registerKnownKey(k.rawKey, { role: "admin", label: k.label });
  }

  let initPromise: Promise<void> | null = null;
  async function init(): Promise<void> {
    if (!initPromise) {
      initPromise = (async () => {
        const persistedKeys = await stateStore.listApiKeys();
        for (const k of persistedKeys) {
          auth.loadPersistedKey(k);
        }
        const persistedLimits = await stateStore.getPolicyLimits();
        if (persistedLimits) {
          engine.updateLimits(deserializeLimits(persistedLimits));
        }
        const persistedReceipts = await stateStore.listReceipts();
        if (persistedReceipts.length > 0) {
          engine.hydrateReceipts(persistedReceipts);
        }
      })();
    }
    return initPromise;
  }

  const dashboardHtml = renderDashboardHtml();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = (req.method ?? "GET").toUpperCase();
    const path = url.pathname;

    try {
      // Public liveness & readiness routes
      if (method === "GET" && path === "/healthz") {
        sendJson(res, 200, { ok: true, service: "gardit-server", version: "0.2.0" });
        return;
      }

      if (method === "GET" && path === "/readyz") {
        const health = await engine.healthCheck();
        if (!health.ok) {
          metrics.recordStoreError();
          sendJson(res, 503, {
            ...health,
            error: {
              code: "STORE_UNAVAILABLE",
              message: health.detail ?? `Backing store "${health.store}" failed readiness check.`,
              hint: "Verify PostgreSQL/Redis connectivity and credentials.",
            },
          });
          return;
        }
        sendJson(res, 200, health);
        return;
      }

      if (method === "GET" && path === "/metrics") {
        const authHeader = req.headers.authorization;
        const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const metricsTokenAuthorized = Boolean(
          options.metricsToken && bearerToken && safeEqualStr(bearerToken, options.metricsToken),
        );
        if (!metricsTokenAuthorized) {
          const principal = auth.authenticate(req);
          requireAdmin(principal);
        }
        let activeKillSwitches = 0;
        let pendingApprovals = 0;
        try {
          const [switches, pending] = await Promise.all([
            engine.listKillSwitches(),
            engine.listApprovals("PENDING"),
          ]);
          activeKillSwitches = switches.filter((s) => s.active).length;
          pendingApprovals = pending.length;
        } catch {
          metrics.recordStoreError();
        }
        res.writeHead(200, {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(metrics.renderPrometheus({ activeKillSwitches, pendingApprovals }));
        return;
      }

      if (method === "GET" && path === "/") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
        });
        res.end(dashboardHtml);
        return;
      }

      if (method === "POST" && path === "/auth/login") {
        const body = await readJsonBody(req);
        const password = typeof body.password === "string" ? body.password : "";
        if (!auth.verifyAdminPassword(password)) {
          throw new AuthError("AUTH_INVALID_KEY", "Invalid admin password.", {
            hint: "Verify GARDIT_ADMIN_PASSWORD matches your login password.",
          });
        }
        const { sessionValue, csrfValue, ttlSec } = auth.issueSessionCookies();
        const secureAttr = options.secureCookies ? "; Secure" : "";
        sendJson(
          res,
          200,
          { ok: true },
          {
            "set-cookie": [
              `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionValue)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttlSec}${secureAttr}`,
              `${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfValue)}; Path=/; SameSite=Lax; Max-Age=${ttlSec}${secureAttr}`,
            ],
          },
        );
        return;
      }

      if (method === "POST" && path === "/auth/logout") {
        const secureAttr = options.secureCookies ? "; Secure" : "";
        sendJson(
          res,
          200,
          { ok: true },
          {
            "set-cookie": [
              `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
              `${CSRF_COOKIE_NAME}=; Path=/; SameSite=Lax; Max-Age=0${secureAttr}`,
            ],
          },
        );
        return;
      }

      // All /auth/me and /v1/* require authentication
      const principal = auth.authenticate(req);

      if (method === "GET" && path === "/auth/me") {
        sendJson(res, 200, { ok: true, principal });
        return;
      }

      // --- Agent & Execution Routes ---
      if (method === "POST" && path === "/v1/authorize") {
        const body = await readJsonBody(req);
        const rawIntent = (body.intent ?? body) as Record<string, unknown>;
        const rawDims = (rawIntent.dimensions ?? {}) as Record<string, unknown>;
        const dims: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawDims)) {
          if (typeof v === "string") dims[k] = v;
        }

        // Server-side agentId binding for grdt_agent_* keys
        if (principal.role === "agent" && principal.agentId) {
          if (dims.agent && dims.agent !== principal.agentId) {
            throw new AuthError(
              "AUTH_AGENT_MISMATCH",
              `Agent key bound to "${principal.agentId}" attempted to authorize as "${dims.agent}".`,
              {
                hint: `Each grdt_agent_* key is locked to its own agentId ("${principal.agentId}") server-side to prevent cross-agent budget spoofing.`,
              },
            );
          }
          dims.agent = principal.agentId;
        }

        const intent: ActionIntent = {
          action: String(rawIntent.action ?? ""),
          rail: String(rawIntent.rail ?? ""),
          amount: parseSerializedMoney(rawIntent.amount, "intent.amount"),
          ...(typeof rawIntent.recipient === "string" ? { recipient: rawIntent.recipient } : {}),
          ...(Array.isArray(rawIntent.splits)
            ? {
                splits: rawIntent.splits.map((s: Record<string, unknown>, i: number) => ({
                  recipient: String(s?.recipient ?? ""),
                  amount: parseSerializedMoney(s?.amount, `splits[${i}].amount`),
                })),
              }
            : {}),
          ...(typeof rawIntent.origin === "string" ? { origin: rawIntent.origin } : {}),
          dimensions: dims,
          ...(typeof rawIntent.idempotencyKey === "string"
            ? { idempotencyKey: rawIntent.idempotencyKey }
            : {}),
          ...(typeof rawIntent.approvalId === "string" ? { approvalId: rawIntent.approvalId } : {}),
          ...(typeof rawIntent.quotedAtMs === "number" ? { quotedAtMs: rawIntent.quotedAtMs } : {}),
          ...(typeof rawIntent.expiresAtMs === "number" ? { expiresAtMs: rawIntent.expiresAtMs } : {}),
          ...(rawIntent.facts && typeof rawIntent.facts === "object"
            ? { facts: rawIntent.facts as Record<string, unknown> }
            : {}),
        };

        let handle;
        try {
          handle = await engine.authorize(intent);
        } catch (err) {
          if (err instanceof ApprovalRequiredError) {
            webhooks.enqueue("approval.created", {
              approvalId: err.approvalId,
              intentHash: err.intentHash,
              action: intent.action,
              rail: intent.rail,
              agentId: dims.agent,
              recipient: intent.recipient,
              amountMicro: err.amountMicro,
              amountFormatted: err.amountFormatted,
              currency: err.currency,
              expiresAtIso: err.expiresAtIso,
            });
          }
          throw err;
        }

        sendJson(res, 200, {
          reservationId: handle.reservationId,
          intentHash: handle.intentHash,
          intent: {
            ...handle.intent,
            amount: serializeMicroMoney(handle.intent.amount),
            ...(handle.intent.splits
              ? {
                  splits: handle.intent.splits.map((s) => ({
                    recipient: s.recipient,
                    amount: serializeMicroMoney(s.amount),
                  })),
                }
              : {}),
          },
        });
        return;
      }

      if (method === "POST" && (path === "/v1/settle" || path === "/v1/release" || path === "/v1/ambiguous")) {
        const body = await readJsonBody(req);
        const reservationId = typeof body.reservationId === "string" ? body.reservationId : "";
        const callerOpts = {
          callerAgentId: principal.agentId,
          isAdmin: principal.role === "admin",
        };

        if (path === "/v1/settle") {
          const actual = body.actualAmount ? parseSerializedMoney(body.actualAmount, "actualAmount") : undefined;
          const externalRef = typeof body.externalRef === "string" ? body.externalRef : undefined;
          const receipt = await engine.settleById(reservationId, actual, externalRef, callerOpts);
          sendJson(res, 200, { receipt });
          return;
        }
        if (path === "/v1/release") {
          const reason = typeof body.reason === "string" ? body.reason : undefined;
          const receipt = await engine.releaseById(reservationId, reason, callerOpts);
          sendJson(res, 200, { receipt });
          return;
        }
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        const receipt = await engine.markAmbiguousById(reservationId, reason, callerOpts);
        sendJson(res, 200, { receipt });
        return;
      }

      // Agent can check status of its own approvalId (without deciding it)
      const approvalMatch = /^\/v1\/approvals\/([^/]+)$/.exec(path);
      if (method === "GET" && approvalMatch) {
        const apprId = decodeURIComponent(approvalMatch[1]!);
        const appr = await engine.getApproval(apprId);
        if (!appr) {
          throw new GarditError("APPROVAL_NOT_FOUND", `Approval "${apprId}" not found.`);
        }
        if (principal.role === "agent" && appr.agentId && principal.agentId && appr.agentId !== principal.agentId) {
          throw new AuthError(
            "AUTH_AGENT_MISMATCH",
            `Agent "${principal.agentId}" cannot view approval belonging to "${appr.agentId}".`,
          );
        }
        sendJson(res, 200, { approval: appr });
        return;
      }

      // --- Admin Routes (grdt_admin_* or UI cookie + CSRF) ---
      requireAdmin(principal);

      if (method === "GET" && path === "/v1/status") {
        const receipts = engine.getReceipts();
        const verification = verifyReceiptChain(receipts, options.publicKeyPem);
        sendJson(res, 200, {
          ok: true,
          receiptCount: receipts.length,
          chainVerified: verification.ok,
          killSwitches: await engine.listKillSwitches(),
        });
        return;
      }

      if (method === "GET" && path === "/v1/receipts") {
        sendJson(res, 200, { receipts: engine.getReceipts() });
        return;
      }

      if (method === "GET" && path === "/v1/receipts/verify") {
        sendJson(res, 200, verifyReceiptChain(engine.getReceipts(), options.publicKeyPem));
        return;
      }

      if (method === "GET" && path === "/v1/kill-switches") {
        sendJson(res, 200, { killSwitches: await engine.listKillSwitches() });
        return;
      }

      if (method === "POST" && path === "/v1/kill-switches") {
        const body = await readJsonBody(req);
        const scope = typeof body.scope === "string" && body.scope.trim() ? body.scope.trim() : "global";
        const active = Boolean(body.active);
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        const record = await engine.setKillSwitch(scope, active, { reason, updatedBy: principal.actorId });
        if (active) {
          webhooks.enqueue("kill_switch.triggered", {
            scope: record.scope,
            active: record.active,
            reason: record.reason,
            updatedBy: record.updatedBy,
            updatedAtMs: record.updatedAtMs,
          });
        }
        const audit = await engine.appendAuditEvent({
          action: active ? "admin:kill_switch_activated" : "admin:kill_switch_cleared",
          actorId: principal.actorId,
          reason,
          facts: { scope, active },
        });
        sendJson(res, 200, { killSwitch: record, auditReceipt: audit });
        return;
      }

      if (method === "GET" && path === "/v1/approvals") {
        const statusParam = url.searchParams.get("status") ?? undefined;
        sendJson(res, 200, { approvals: await engine.listApprovals(statusParam as never) });
        return;
      }

      const approveMatch = /^\/v1\/approvals\/([^/]+)\/(approve|reject)$/.exec(path);
      if (method === "POST" && approveMatch) {
        const approvalId = decodeURIComponent(approveMatch[1]!);
        const decision = approveMatch[2] === "approve" ? "APPROVED" : "REJECTED";
        const body = await readJsonBody(req);
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        const record = await engine.decideApproval({
          approvalId,
          decision,
          decidedBy: principal.actorId,
          reason,
        });
        webhooks.enqueue("approval.decided", {
          approvalId: record.approvalId,
          intentHash: record.intentHash,
          decision: record.status,
          action: record.action,
          rail: record.rail,
          agentId: record.agentId,
          amountMicro: record.amountMicro,
          currency: record.currency,
          decidedBy: record.decidedBy,
          reason: record.reason,
        });
        const audit = await engine.appendAuditEvent({
          action: decision === "APPROVED" ? "admin:approval_approved" : "admin:approval_rejected",
          actorId: principal.actorId,
          reason,
          facts: { approvalId, intentHash: record.intentHash },
        });
        sendJson(res, 200, { approval: record, auditReceipt: audit });
        return;
      }

      if (method === "GET" && path === "/v1/policies") {
        const limits = engine.getLimits();
        sendJson(res, 200, {
          limits: {
            perAction: limits.perAction ? serializeMicroMoney(limits.perAction) : null,
            buckets: (limits.buckets ?? []).map((b) => ({
              dimension: b.dimension,
              window: b.window,
              maxAmount: b.maxAmount ? serializeMicroMoney(b.maxAmount) : null,
              maxCount: b.maxCount ?? null,
            })),
          },
        });
        return;
      }

      if (method === "PUT" && path === "/v1/policies") {
        const body = await readJsonBody(req);
        const current = engine.getLimits();
        const nextPerAction =
          typeof body.perActionUsd === "string" && body.perActionUsd.trim()
            ? usd(body.perActionUsd.trim())
            : current.perAction;
        const nextLimits = { ...current, perAction: nextPerAction };
        engine.updateLimits(nextLimits);
        await stateStore.savePolicyLimits(serializeLimits(nextLimits));
        const audit = await engine.appendAuditEvent({
          action: "admin:policy_updated",
          actorId: principal.actorId,
          facts: { perActionUsd: nextPerAction ? serializeMicroMoney(nextPerAction) : null },
        });
        sendJson(res, 200, {
          ok: true,
          perAction: nextPerAction ? serializeMicroMoney(nextPerAction) : null,
          auditReceipt: audit,
        });
        return;
      }

      if (method === "POST" && path === "/v1/reconcile") {
        const body = await readJsonBody(req);
        const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey : "";
        const resolution = body.resolution === "COMMITTED" ? "COMMITTED" : "RELEASED";
        if (!idempotencyKey) {
          throw new FactBindingError("CHECK_08_IDEMPOTENCY_REQUIRED", "idempotencyKey is required for /v1/reconcile.");
        }
        await engine.reconcile({
          idempotencyKey,
          resolution,
          actualAmountMicro: body.actualAmountMicro ? BigInt(String(body.actualAmountMicro)) : undefined,
        });
        const audit = await engine.appendAuditEvent({
          action: "admin:manual_reconcile",
          actorId: principal.actorId,
          facts: { idempotencyKey, resolution },
        });
        sendJson(res, 200, { ok: true, idempotencyKey, resolution, auditReceipt: audit });
        return;
      }

      if (method === "GET" && path === "/v1/keys") {
        sendJson(res, 200, { keys: auth.listKeys() });
        return;
      }

      if (method === "POST" && path === "/v1/keys") {
        const body = await readJsonBody(req);
        const role = body.role === "admin" ? "admin" : "agent";
        const label = typeof body.label === "string" ? body.label : `${role}-key`;
        const agentId = typeof body.agentId === "string" ? body.agentId : undefined;
        const minted = auth.mintApiKey({ role, label, agentId });
        await stateStore.saveApiKey(minted.fullRecord);
        const audit = await engine.appendAuditEvent({
          action: "admin:api_key_minted",
          actorId: principal.actorId,
          facts: { keyId: minted.record.id, role, agentId: minted.record.agentId },
        });
        sendJson(res, 201, { rawKey: minted.rawKey, record: minted.record, auditReceipt: audit });
        return;
      }

      const keyMatch = /^\/v1\/keys\/([^/]+)$/.exec(path);
      if (method === "DELETE" && keyMatch) {
        const id = decodeURIComponent(keyMatch[1]!);
        const revokedAtMs = auth.revokeKey(id);
        if (revokedAtMs === null) {
          throw new GarditError("INTERNAL_GUARD_ERROR", `API key "${id}" not found or already revoked.`);
        }
        await stateStore.revokeApiKey(id, revokedAtMs);
        const audit = await engine.appendAuditEvent({
          action: "admin:api_key_revoked",
          actorId: principal.actorId,
          facts: { keyId: id },
        });
        sendJson(res, 200, { ok: true, id, auditReceipt: audit });
        return;
      }

      sendJson(res, 404, {
        error: {
          code: "NOT_FOUND",
          message: `Route ${method} ${path} does not exist on gardit-server.`,
          hint: "Check the Control Plane API documentation or GET /healthz.",
        },
      });
    } catch (err) {
      sendError(res, err, metrics);
    }
  });

  return {
    server,
    engine,
    auth,
    webhooks,
    init,
    async listen(port = 8080, host = "0.0.0.0") {
      await init();
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          const boundPort = typeof addr === "object" && addr ? addr.port : port;
          const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
          resolve({ url: `http://${displayHost}:${boundPort}`, port: boundPort });
        });
      });
    },
    close() {
      webhooks.close();
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
