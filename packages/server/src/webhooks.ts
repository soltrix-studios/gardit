import { createHmac, randomUUID } from "node:crypto";
import { redactValue } from "gardit";
import { safeEqualStr } from "./auth.js";

export type WebhookEventType =
  | "approval.created"
  | "approval.decided"
  | "kill_switch.triggered"
  | "receipt.ambiguous";

export interface WebhookTargetConfig {
  readonly url: string;
  readonly secret: string;
  readonly events?: readonly WebhookEventType[];
}

export interface WebhookDispatcherOptions {
  readonly targets: readonly WebhookTargetConfig[];
  readonly allowInsecure?: boolean;
  readonly timeoutMs?: number;
  readonly maxQueueSize?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly fetchFn?: typeof globalThis.fetch;
  readonly onDelivery?: (status: "success" | "failed" | "dropped", event: WebhookEventType) => void;
}

interface QueuedDelivery {
  readonly deliveryId: string;
  readonly event: WebhookEventType;
  readonly timestampIso: string;
  readonly timestampSec: number;
  readonly body: string;
  readonly targetUrl: string;
  readonly secret: string;
  attempt: number;
}

const DEFAULT_RETRY_DELAYS_MS = [1_000, 4_000, 15_000];
const DEFAULT_MAX_QUEUE_SIZE = 1_000;
const DEFAULT_TIMEOUT_MS = 5_000;

function stripBrackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

export function validateWebhookUrl(
  rawUrl: string,
  opts: { allowInsecure?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid webhook URL "${rawUrl}".`);
  }

  const allowedProtocols = opts.allowInsecure ? new Set(["https:", "http:"]) : new Set(["https:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error(
      `Webhook URL "${rawUrl}" uses unsupported protocol "${parsed.protocol}" (HTTPS required unless allowInsecure is true).`,
    );
  }

  const host = stripBrackets(parsed.hostname.toLowerCase());
  const isBlockedMetadata =
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    host === "fd00:ec2::254" ||
    host.startsWith("fe80:") ||
    host === "metadata.google.internal" ||
    host === "metadata.goog";

  if (isBlockedMetadata) {
    throw new Error(`Webhook URL "${rawUrl}" targets a blocked link-local or cloud metadata address.`);
  }

  return parsed;
}

export function signWebhookPayload(
  secret: string,
  timestampSec: number,
  rawBody: string,
): string {
  const sig = createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest("hex");
  return `t=${timestampSec},v1=${sig}`;
}

export function verifyWebhookSignature(
  secret: string,
  header: string,
  rawBody: string,
  opts: { toleranceSec?: number; nowSec?: number } = {},
): boolean {
  if (!secret || !header) return false;
  const parts = header.split(",").map((p) => p.trim());
  let tsStr = "";
  let sigHex = "";
  for (const part of parts) {
    if (part.startsWith("t=")) {
      tsStr = part.slice(2);
    } else if (part.startsWith("v1=")) {
      sigHex = part.slice(3);
    }
  }
  if (!tsStr || !sigHex) return false;
  const ts = Number(tsStr);
  if (!Number.isFinite(ts) || ts <= 0) return false;

  const toleranceSec = opts.toleranceSec ?? 300;
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > toleranceSec) return false;

  const expected = createHmac("sha256", secret)
    .update(`${tsStr}.${rawBody}`)
    .digest("hex");
  return safeEqualStr(sigHex, expected);
}

function shouldRetryStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export class WebhookDispatcher {
  private readonly targets: Array<{ url: string; secret: string; events: Set<WebhookEventType> | null }>;
  private readonly timeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly onDelivery?: WebhookDispatcherOptions["onDelivery"];

  private readonly queue: QueuedDelivery[] = [];
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private draining = false;
  private closed = false;
  private inFlight = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(options: WebhookDispatcherOptions) {
    this.targets = options.targets.map((t) => {
      const validated = validateWebhookUrl(t.url, { allowInsecure: options.allowInsecure });
      return {
        url: validated.toString(),
        secret: t.secret,
        events: t.events && t.events.length > 0 ? new Set(t.events) : null,
      };
    });
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.onDelivery = options.onDelivery;
  }

  enqueue(event: WebhookEventType, data: Record<string, unknown>): void {
    if (this.closed || this.targets.length === 0) return;

    const nowMs = Date.now();
    const timestampSec = Math.floor(nowMs / 1000);
    const timestampIso = new Date(nowMs).toISOString();
    const sanitized = redactValue(data);

    for (const target of this.targets) {
      if (target.events && !target.events.has(event)) continue;

      const deliveryId = `whd_${randomUUID()}`;
      const body = JSON.stringify({
        id: deliveryId,
        event,
        timestampIso,
        data: sanitized,
      });

      if (this.queue.length >= this.maxQueueSize) {
        const dropped = this.queue.shift();
        if (dropped) {
          this.onDelivery?.("dropped", dropped.event);
        }
      }

      this.queue.push({
        deliveryId,
        event,
        timestampIso,
        timestampSec,
        body,
        targetUrl: target.url,
        secret: target.secret,
        attempt: 0,
      });
    }

    if (!this.draining) {
      this.draining = true;
      queueMicrotask(() => {
        void this.drain();
      });
    }
  }

  private checkIdle(): void {
    if (this.queue.length === 0 && this.inFlight === 0 && this.retryTimers.size === 0 && !this.draining) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private async drain(): Promise<void> {
    try {
      while (!this.closed && this.queue.length > 0) {
        const item = this.queue.shift()!;
        this.inFlight += 1;
        try {
          await this.deliverOne(item);
        } finally {
          this.inFlight -= 1;
        }
      }
    } finally {
      this.draining = false;
      this.checkIdle();
    }
  }

  private scheduleRetry(item: QueuedDelivery): void {
    if (this.closed || item.attempt >= this.retryDelaysMs.length) {
      this.onDelivery?.("failed", item.event);
      return;
    }
    const baseDelay = this.retryDelaysMs[item.attempt] ?? 1_000;
    const jitter = baseDelay > 0 ? Math.floor(Math.random() * Math.max(1, Math.floor(baseDelay * 0.2))) : 0;
    item.attempt += 1;

    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (this.closed) {
        this.checkIdle();
        return;
      }
      if (this.queue.length >= this.maxQueueSize) {
        const dropped = this.queue.shift();
        if (dropped) {
          this.onDelivery?.("dropped", dropped.event);
        }
      }
      this.queue.push(item);
      if (!this.draining) {
        this.draining = true;
        void this.drain();
      } else {
        this.checkIdle();
      }
    }, baseDelay + jitter);
    timer.unref?.();
    this.retryTimers.add(timer);
  }

  private async deliverOne(item: QueuedDelivery): Promise<void> {
    const signature = signWebhookPayload(item.secret, item.timestampSec, item.body);
    try {
      const res = await this.fetchFn(item.targetUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          "content-type": "application/json",
          "user-agent": "gardit-server/0.2.1",
          "x-gardit-event": item.event,
          "x-gardit-delivery": item.deliveryId,
          "x-gardit-timestamp": String(item.timestampSec),
          "x-gardit-signature": signature,
        },
        body: item.body,
      });

      if (res.ok) {
        this.onDelivery?.("success", item.event);
        return;
      }
      if (shouldRetryStatus(res.status)) {
        this.scheduleRetry(item);
        return;
      }
      this.onDelivery?.("failed", item.event);
    } catch {
      this.scheduleRetry(item);
    }
  }

  async flush(): Promise<void> {
    if (
      this.queue.length === 0 &&
      this.inFlight === 0 &&
      this.retryTimers.size === 0 &&
      !this.draining
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    for (const timer of this.retryTimers) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.draining = false;
    this.checkIdle();
  }
}
