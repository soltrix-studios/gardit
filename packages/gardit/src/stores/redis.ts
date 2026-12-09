import { GarditError, StoreUnavailableError } from "../errors.js";
import { assertSafeMicroAmount } from "../money.js";
import { redactValue } from "../receipts.js";
import {
  getWindowBounds,
  type ApprovalRecord,
  type ApprovalStatus,
  type BucketUsage,
  type CreateApprovalRequest,
  type DecideApprovalRequest,
  type IdempotencyState,
  type KillSwitchRecord,
  type MarkAmbiguousRequest,
  type ReconcileRequest,
  type ReleaseRequest,
  type ReservationMetadata,
  type ReservationRecord,
  type ReserveOutcome,
  type ReserveRequest,
  type SettleOutcome,
  type SettleRequest,
  type StoreAdapter,
  type StoreHealthStatus,
  type WindowUnit,
} from "./types.js";

/** Duck-typed Redis client compatible with `ioredis` and `node-redis` adapters. */
export interface RedisEvalClient {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
  ping?(): Promise<string>;
}

/**
 * Atomic Lua `RESERVE_LUA`:
 * - Zero dynamic key construction inside Lua (every kill switch key, optional approval key,
 *   idempotency key, reservation key, slice key, and expiry ZSET key is passed explicitly in KEYS[]).
 * - Checks active kill switches at the very top (even before consuming approvals or checking budgets).
 * - Atomically verifies & consumes single-use `approvalId` (`APPROVED -> CONSUMED`) inside the same
 *   Lua transaction as budget reservation.
 * - Encodes `<reservationId>:<amountMicro>` directly inside each bucket's expiry ZSET member so
 *   reaping expired leases requires zero extra key lookups.
 */
const RESERVE_LUA = `
-- KEYS[1] = idempotency key ("" if none)
-- KEYS[2] = reservation key
-- KEYS[3] = approval key ("" if none)
-- KEYS[4 .. 4 + K - 1] = kill switch keys
-- KEYS[4 + K .. 4 + K + 2*N - 1] = pairs of (sliceKey_i, expZsetKey_i)
-- ARGV[1] = reservationId
-- ARGV[2] = amountMicro (integer <= 2^53 - 1)
-- ARGV[3] = intentHash
-- ARGV[4] = idempotencyTtlMs
-- ARGV[5] = leaseTtlMs
-- ARGV[6] = killCount (K)
-- ARGV[7] = requestingAgentId ("" if none)
-- ARGV[8] = bucketSpecs JSON: [{ "label": "...", "maxAmount": number|null, "maxCount": number|null, "ttlMs": number }]

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local idemKey = KEYS[1]
local resKey = KEYS[2]
local apprKey = KEYS[3]
local reservationId = ARGV[1]
local amount = tonumber(ARGV[2])
local intentHash = ARGV[3]
local idemTtlMs = tonumber(ARGV[4])
local leaseTtlMs = tonumber(ARGV[5])
local killCount = tonumber(ARGV[6])
local requestingAgentId = ARGV[7]
local specs = cjson.decode(ARGV[8])

-- 0. Enforce kill switches atomically FIRST
for i = 1, killCount do
  local kKey = KEYS[3 + i]
  local rawKill = redis.call('GET', kKey)
  if rawKill then
    local ks = cjson.decode(rawKill)
    if ks.active then
      return cjson.encode({
        ok = false,
        code = 'KILL_SWITCH_ACTIVE',
        killScope = ks.scope,
        killReason = ks.reason
      })
    end
  end
end

-- 1. Validate single-use approvalId (read-only until Phase 4 commit)
local apprObj = nil
if apprKey ~= '' then
  local rawAppr = redis.call('GET', apprKey)
  if not rawAppr then
    return cjson.encode({ ok = false, code = 'APPROVAL_NOT_FOUND' })
  end
  apprObj = cjson.decode(rawAppr)
  if apprObj.status == 'REJECTED' then
    return cjson.encode({
      ok = false,
      code = 'APPROVAL_REJECTED',
      approvalId = apprObj.approvalId,
      approvalReason = apprObj.reason
    })
  elseif apprObj.status == 'EXPIRED' or tonumber(apprObj.expiresAtMs) <= nowMs then
    apprObj.status = 'EXPIRED'
    redis.call('SET', apprKey, cjson.encode(apprObj), 'KEEPTTL')
    return cjson.encode({
      ok = false,
      code = 'APPROVAL_EXPIRED',
      approvalId = apprObj.approvalId,
      approvalExpiredAtMs = tonumber(apprObj.expiresAtMs)
    })
  elseif apprObj.status == 'CONSUMED' then
    return cjson.encode({ ok = false, code = 'APPROVAL_ALREADY_CONSUMED', approvalId = apprObj.approvalId })
  elseif apprObj.status == 'PENDING' then
    return cjson.encode({ ok = false, code = 'APPROVAL_PENDING', approvalId = apprObj.approvalId })
  elseif apprObj.intentHash ~= intentHash then
    return cjson.encode({ ok = false, code = 'APPROVAL_INTENT_MISMATCH', approvalId = apprObj.approvalId })
  elseif apprObj.agentId and requestingAgentId ~= '' and apprObj.agentId ~= requestingAgentId then
    return cjson.encode({ ok = false, code = 'APPROVAL_AGENT_MISMATCH', approvalId = apprObj.approvalId })
  end
end

-- 2. Reap expired reservations directly from per-bucket expiry ZSETs (<resId>:<amountMicro>)
local baseOffset = 3 + killCount
local sliceKeys = {}
local expZsetKeys = {}
for i, spec in ipairs(specs) do
  local sKey = KEYS[baseOffset + (i - 1) * 2 + 1]
  local zKey = KEYS[baseOffset + (i - 1) * 2 + 2]
  sliceKeys[i] = sKey
  expZsetKeys[i] = zKey

  local expiredMembers = redis.call('ZRANGEBYSCORE', zKey, '-inf', nowMs)
  for _, member in ipairs(expiredMembers) do
    local amtStr = string.match(member, ':(%d+)$')
    local expAmt = tonumber(amtStr or '0')
    local curRes = tonumber(redis.call('HGET', sKey, 'reserved') or '0')
    local nextRes = curRes - expAmt
    if nextRes < 0 then nextRes = 0 end
    redis.call('HSET', sKey, 'reserved', tostring(nextRes))

    local curCnt = tonumber(redis.call('HGET', sKey, 'count') or '0')
    if curCnt > 0 then
      redis.call('HSET', sKey, 'count', tostring(curCnt - 1))
    end
    redis.call('ZREM', zKey, member)
  end
end

-- 3. Check idempotency state (4-state machine)
if idemKey ~= '' then
  local rawIdem = redis.call('GET', idemKey)
  if rawIdem then
    local idem = cjson.decode(rawIdem)
    if idem.state == 'COMMITTED' then
      if idem.intentHash ~= intentHash then
        return cjson.encode({ ok = false, code = 'IDEMPOTENCY_CONFLICT', idempotencyState = 'COMMITTED' })
      end
      return cjson.encode({
        ok = false,
        code = 'ALREADY_COMMITTED',
        originalReceiptId = idem.receiptId or idem.reservationId or 'unknown',
        cachedReceipt = idem.receipt
      })
    elseif idem.state == 'IN_FLIGHT' then
      if idem.intentHash ~= intentHash then
        return cjson.encode({ ok = false, code = 'IDEMPOTENCY_CONFLICT', idempotencyState = 'IN_FLIGHT' })
      end
      return cjson.encode({ ok = false, code = 'IN_FLIGHT_DUPLICATE', idempotencyState = 'IN_FLIGHT' })
    elseif idem.state == 'AMBIGUOUS' then
      return cjson.encode({ ok = false, code = 'AMBIGUOUS_LOCKED', idempotencyState = 'AMBIGUOUS' })
    end
  end
end

-- 4. Pure read-only validation pass across all buckets
for i, spec in ipairs(specs) do
  local sKey = sliceKeys[i]
  local spent = tonumber(redis.call('HGET', sKey, 'spent') or '0')
  local reserved = tonumber(redis.call('HGET', sKey, 'reserved') or '0')
  local count = tonumber(redis.call('HGET', sKey, 'count') or '0')

  if spec.maxAmount ~= cjson.null and spec.maxAmount ~= nil then
    local maxAmt = tonumber(spec.maxAmount)
    if spent + reserved + amount > maxAmt then
      local rem = maxAmt - (spent + reserved)
      if rem < 0 then rem = 0 end
      return cjson.encode({
        ok = false,
        code = 'BUDGET_EXCEEDED',
        bucket = spec.label,
        remainingMicro = tostring(rem)
      })
    end
  end

  if spec.maxCount ~= cjson.null and spec.maxCount ~= nil then
    local maxCnt = tonumber(spec.maxCount)
    if count + 1 > maxCnt then
      return cjson.encode({
        ok = false,
        code = 'VELOCITY_EXCEEDED',
        bucket = spec.label
      })
    end
  end
end

-- 5. Commit reservation + consume approval + IN_FLIGHT lock atomically
if apprKey ~= '' and apprObj ~= nil then
  apprObj.status = 'CONSUMED'
  apprObj.consumedAtMs = nowMs
  redis.call('SET', apprKey, cjson.encode(apprObj), 'KEEPTTL')
end

local zMember = reservationId .. ':' .. tostring(amount)
local expScore = nowMs + leaseTtlMs

for i, spec in ipairs(specs) do
  local sKey = sliceKeys[i]
  local zKey = expZsetKeys[i]
  redis.call('HINCRBY', sKey, 'reserved', amount)
  redis.call('HINCRBY', sKey, 'count', 1)
  redis.call('PEXPIRE', sKey, spec.ttlMs)
  redis.call('ZADD', zKey, expScore, zMember)
  redis.call('PEXPIRE', zKey, spec.ttlMs)
end

redis.call('HSET', resKey,
  'status', 'RESERVED',
  'amount', tostring(amount),
  'intentHash', intentHash,
  'idemKey', idemKey,
  'zMember', zMember
)
redis.call('PEXPIRE', resKey, leaseTtlMs + 60000)

if idemKey ~= '' then
  redis.call('SET', idemKey, cjson.encode({
    state = 'IN_FLIGHT',
    intentHash = intentHash,
    reservationId = reservationId
  }), 'PX', idemTtlMs)
end

return cjson.encode({ ok = true, reservationId = reservationId })
`;

const SETTLE_LUA = `
-- KEYS[1] = idempotency key ("" if none)
-- KEYS[2] = reservation key
-- KEYS[3 .. 3 + 2*N - 1] = pairs of (sliceKey_i, expZsetKey_i)
-- ARGV[1] = reservationId
-- ARGV[2] = actualAmountMicro
-- ARGV[3] = receiptJson
-- ARGV[4] = idempotencyTtlMs
local idemKeyArg = KEYS[1]
local resKey = KEYS[2]
local reservationId = ARGV[1]
local actual = tonumber(ARGV[2])
local receiptJson = ARGV[3]
local idemTtlMs = tonumber(ARGV[4])

local status = redis.call('HGET', resKey, 'status')
if status == 'SETTLED' then
  return cjson.encode({ lateSettlement = false })
end

local reservedAmt = tonumber(redis.call('HGET', resKey, 'amount') or '0')
local zMember = redis.call('HGET', resKey, 'zMember') or ''
local idemKey = redis.call('HGET', resKey, 'idemKey')
if not idemKey or idemKey == '' then idemKey = idemKeyArg end
local intentHash = redis.call('HGET', resKey, 'intentHash') or ''

local lateSettlement = false
local numPairs = math.floor((#KEYS - 2) / 2)

for i = 1, numPairs do
  local sKey = KEYS[2 + (i - 1) * 2 + 1]
  local zKey = KEYS[2 + (i - 1) * 2 + 2]

  if zMember ~= '' then
    local removed = redis.call('ZREM', zKey, zMember)
    if removed > 0 then
      local curRes = tonumber(redis.call('HGET', sKey, 'reserved') or '0')
      local nextRes = curRes - reservedAmt
      if nextRes < 0 then nextRes = 0 end
      redis.call('HSET', sKey, 'reserved', tostring(nextRes))
    else
      lateSettlement = true
      redis.call('HINCRBY', sKey, 'count', 1)
    end
  else
    lateSettlement = true
    redis.call('HINCRBY', sKey, 'count', 1)
  end

  redis.call('HINCRBY', sKey, 'spent', actual)
end

if not status or status == 'RELEASED' then
  lateSettlement = true
end

if status then
  redis.call('HSET', resKey, 'status', 'SETTLED', 'actual', tostring(actual))
end

if idemKey ~= '' then
  local receipt = cjson.decode(receiptJson)
  if lateSettlement then
    receipt.lateSettlement = true
  end
  if intentHash == '' then
    intentHash = receipt.intentHash or ''
  end
  redis.call('SET', idemKey, cjson.encode({
    state = 'COMMITTED',
    intentHash = intentHash,
    reservationId = reservationId,
    receiptId = receipt.receiptId,
    receipt = receipt
  }), 'PX', idemTtlMs)
end

return cjson.encode({ lateSettlement = lateSettlement })
`;

const RELEASE_LUA = `
-- KEYS[1] = idempotency key ("" if none)
-- KEYS[2] = reservation key
-- KEYS[3 .. 3 + 2*N - 1] = pairs of (sliceKey_i, expZsetKey_i)
-- ARGV[1] = reservationId
-- ARGV[2] = idempotencyTtlMs
local idemKeyArg = KEYS[1]
local resKey = KEYS[2]
local reservationId = ARGV[1]
local idemTtlMs = tonumber(ARGV[2])

local status = redis.call('HGET', resKey, 'status')
if not status or status == 'RELEASED' or status == 'SETTLED' then
  return 0
end

local reservedAmt = tonumber(redis.call('HGET', resKey, 'amount') or '0')
local zMember = redis.call('HGET', resKey, 'zMember') or ''
local idemKey = redis.call('HGET', resKey, 'idemKey')
if not idemKey or idemKey == '' then idemKey = idemKeyArg end
local intentHash = redis.call('HGET', resKey, 'intentHash') or ''

local numPairs = math.floor((#KEYS - 2) / 2)
for i = 1, numPairs do
  local sKey = KEYS[2 + (i - 1) * 2 + 1]
  local zKey = KEYS[2 + (i - 1) * 2 + 2]
  if zMember ~= '' then
    local removed = redis.call('ZREM', zKey, zMember)
    if removed > 0 then
      local curRes = tonumber(redis.call('HGET', sKey, 'reserved') or '0')
      local nextRes = curRes - reservedAmt
      if nextRes < 0 then nextRes = 0 end
      redis.call('HSET', sKey, 'reserved', tostring(nextRes))
      local curCnt = tonumber(redis.call('HGET', sKey, 'count') or '0')
      if curCnt > 0 then
        redis.call('HSET', sKey, 'count', tostring(curCnt - 1))
      end
    end
  end
end

redis.call('HSET', resKey, 'status', 'RELEASED')

if idemKey ~= '' then
  redis.call('SET', idemKey, cjson.encode({
    state = 'RELEASED',
    intentHash = intentHash,
    reservationId = reservationId
  }), 'PX', idemTtlMs)
end
return 1
`;

const AMBIGUOUS_LUA = `
local idemKeyArg = KEYS[1]
local resKey = KEYS[2]
local reservationId = ARGV[1]
local receiptJson = ARGV[2]
local idemTtlMs = tonumber(ARGV[3])

local status = redis.call('HGET', resKey, 'status')
if status == 'RESERVED' then
  redis.call('HSET', resKey, 'status', 'AMBIGUOUS')
end
local idemKey = redis.call('HGET', resKey, 'idemKey')
if not idemKey or idemKey == '' then idemKey = idemKeyArg end
local intentHash = redis.call('HGET', resKey, 'intentHash') or ''
if idemKey ~= '' then
  local receipt = cjson.decode(receiptJson)
  if intentHash == '' then
    intentHash = receipt.intentHash or ''
  end
  redis.call('SET', idemKey, cjson.encode({
    state = 'AMBIGUOUS',
    intentHash = intentHash,
    reservationId = reservationId,
    receiptId = receipt.receiptId,
    receipt = receipt
  }), 'PX', idemTtlMs)
end
return 1
`;

export interface RedisStoreOptions {
  /**
   * Key prefix. Defaults to `"{gardit}"` using a Redis Cluster hash-tag so all multi-key
   * Lua operations map to a single slot (preventing `CROSSSLOT` errors in Redis Cluster).
   */
  readonly prefix?: string;
  readonly idempotencyTtlMs?: number;
}

/**
 * Distributed atomic RedisStore powered by Lua `EVAL`.
 */
export class RedisStore implements StoreAdapter {
  private readonly client: RedisEvalClient;
  private readonly prefix: string;
  private readonly defaultIdemTtlMs: number;
  private readonly reservationBuckets = new Map<string, readonly { sliceKey: string; expZsetKey: string }[]>();

  constructor(client: RedisEvalClient, options: RedisStoreOptions = {}) {
    this.client = client;
    this.prefix = options.prefix ?? "{gardit}";
    this.defaultIdemTtlMs = options.idempotencyTtlMs ?? 86_400_000;
  }

  private resKey(id: string): string {
    return `${this.prefix}:res:${id}`;
  }

  private resMetaKey(id: string): string {
    return `${this.prefix}:res_meta:${id}`;
  }

  private idemKey(key?: string): string {
    return key ? `${this.prefix}:idem:${key}` : "";
  }

  private killKey(scope: string): string {
    return `${this.prefix}:kill:${scope}`;
  }

  private killIndexKey(): string {
    return `${this.prefix}:kill_scopes`;
  }

  private approvalKey(approvalId?: string): string {
    return approvalId ? `${this.prefix}:appr:${approvalId}` : "";
  }

  private approvalIndexKey(): string {
    return `${this.prefix}:appr_ids`;
  }

  private bucketSliceKey(bucketKey: string, window: WindowUnit, windowStartMs: number): string {
    return `${this.prefix}:bkt:${bucketKey}:${window}:${windowStartMs}`;
  }

  private bucketExpZsetKey(sliceKey: string): string {
    return `${this.prefix}:bkt_exp:${sliceKey}`;
  }

  async reserve(req: ReserveRequest): Promise<ReserveOutcome> {
    assertSafeMicroAmount(req.amountMicro, "RedisStore.reserve.amountMicro");
    const nowMs = req.nowMs ?? Date.now();

    const killKeys = (req.killSwitchScopes ?? []).map((s) => this.killKey(s));
    const keyPairs: string[] = [];
    const sliceTrack: { sliceKey: string; expZsetKey: string }[] = [];

    const specs = req.buckets.map((b) => {
      if (b.maxAmountMicro !== undefined) {
        assertSafeMicroAmount(b.maxAmountMicro, `bucket(${b.bucketKey}).maxAmountMicro`);
      }
      const { windowStartMs, windowEndMs } = getWindowBounds(b.window, nowMs);
      const ttlMs = Math.max(60_000, windowEndMs - nowMs + 60_000);
      const sKey = this.bucketSliceKey(b.bucketKey, b.window, windowStartMs);
      const zKey = this.bucketExpZsetKey(sKey);
      keyPairs.push(sKey, zKey);
      sliceTrack.push({ sliceKey: sKey, expZsetKey: zKey });
      return {
        label: `${b.bucketKey}:${b.window}`,
        maxAmount: b.maxAmountMicro !== undefined ? Number(b.maxAmountMicro) : null,
        maxCount: b.maxCount ?? null,
        ttlMs,
      };
    });

    const keys = [
      this.idemKey(req.idempotencyKey),
      this.resKey(req.reservationId),
      this.approvalKey(req.approvalId),
      ...killKeys,
      ...keyPairs,
    ];

    try {
      const raw = await this.client.eval(
        RESERVE_LUA,
        keys.length,
        ...keys,
        req.reservationId,
        Number(req.amountMicro),
        req.intentHash,
        req.idempotencyTtlMs,
        req.leaseTtlMs,
        killKeys.length,
        req.requestingAgentId ?? "",
        JSON.stringify(specs),
      );

      const parsed = JSON.parse(String(raw)) as {
        ok: boolean;
        reservationId?: string;
        code?: string;
        bucket?: string;
        remainingMicro?: string;
        idempotencyState?: IdempotencyState;
        originalReceiptId?: string;
        cachedReceipt?: unknown;
        killScope?: string;
        killReason?: string;
        approvalId?: string;
        approvalReason?: string;
        approvalExpiredAtMs?: number;
      };

      if (parsed.ok) {
        this.reservationBuckets.set(req.reservationId, sliceTrack);
        const agentId = req.requestingAgentId ?? req.metadata?.agentId;
        const metaPayload = {
          agentId,
          currency: req.currency,
          amountMicro: req.amountMicro.toString(10),
          intentHash: req.intentHash,
          idempotencyKey: req.idempotencyKey,
          expiresAtMs: nowMs + req.leaseTtlMs,
          metadata: req.metadata ? (redactValue(req.metadata) as ReservationMetadata) : undefined,
          sliceTrack,
        };
        const metaTtlMs = Math.max(req.leaseTtlMs, req.idempotencyTtlMs) + 60_000;
        const SAVE_META = `redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2])); return 1`;
        await this.client.eval(SAVE_META, 1, this.resMetaKey(req.reservationId), JSON.stringify(metaPayload), metaTtlMs);
        return { ok: true, reservationId: parsed.reservationId ?? req.reservationId };
      }
      if (parsed.code === "ALREADY_COMMITTED") {
        return {
          ok: false,
          code: "ALREADY_COMMITTED",
          originalReceiptId: parsed.originalReceiptId ?? "unknown",
          cachedReceipt: parsed.cachedReceipt as never,
        };
      }
      return {
        ok: false,
        code: (parsed.code ?? "BUDGET_EXCEEDED") as "BUDGET_EXCEEDED",
        bucket: parsed.bucket,
        remainingMicro:
          parsed.remainingMicro !== undefined ? BigInt(parsed.remainingMicro) : undefined,
        idempotencyState: parsed.idempotencyState,
        killScope: parsed.killScope,
        killReason: parsed.killReason,
        approvalId: parsed.approvalId,
        approvalReason: parsed.approvalReason,
        approvalExpiredAtMs: parsed.approvalExpiredAtMs,
      };
    } catch (err) {
      throw new StoreUnavailableError(
        `RedisStore.reserve failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  private async loadReservationMeta(reservationId: string): Promise<{
    agentId?: string;
    currency?: string;
    amountMicro?: string;
    intentHash?: string;
    idempotencyKey?: string;
    expiresAtMs?: number;
    metadata?: ReservationMetadata;
    sliceTrack?: readonly { sliceKey: string; expZsetKey: string }[];
  } | null> {
    const GET_META = `return redis.call('GET', KEYS[1])`;
    const raw = await this.client.eval(GET_META, 1, this.resMetaKey(reservationId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(String(raw));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  private async resolveBucketKeyPairs(
    reservationId: string,
    fallbackBuckets?: ReserveRequest["buckets"],
    nowMs = Date.now(),
    metaSliceTrack?: readonly { sliceKey: string; expZsetKey: string }[],
  ): Promise<string[]> {
    const tracked = this.reservationBuckets.get(reservationId) ?? metaSliceTrack;
    if (tracked) {
      return tracked.flatMap((t) => [t.sliceKey, t.expZsetKey]);
    }
    if (fallbackBuckets) {
      return fallbackBuckets.flatMap((b) => {
        const { windowStartMs } = getWindowBounds(b.window, nowMs);
        const sKey = this.bucketSliceKey(b.bucketKey, b.window, windowStartMs);
        return [sKey, this.bucketExpZsetKey(sKey)];
      });
    }
    return [];
  }

  async settle(req: SettleRequest): Promise<SettleOutcome> {
    assertSafeMicroAmount(req.actualAmountMicro, "RedisStore.settle.actualAmountMicro");
    const nowMs = req.nowMs ?? Date.now();
    try {
      const hasLocal = this.reservationBuckets.has(req.reservationId);
      const meta = hasLocal ? null : await this.loadReservationMeta(req.reservationId);
      const keyPairs = await this.resolveBucketKeyPairs(
        req.reservationId,
        req.buckets,
        nowMs,
        meta?.sliceTrack,
      );
      const keys = [
        this.idemKey(req.receipt.idempotencyKey ?? meta?.idempotencyKey),
        this.resKey(req.reservationId),
        ...keyPairs,
      ];

      const raw = await this.client.eval(
        SETTLE_LUA,
        keys.length,
        ...keys,
        req.reservationId,
        Number(req.actualAmountMicro),
        JSON.stringify(req.receipt),
        this.defaultIdemTtlMs,
      );
      this.reservationBuckets.delete(req.reservationId);
      const parsed = JSON.parse(String(raw)) as { lateSettlement?: boolean };
      return { lateSettlement: Boolean(parsed.lateSettlement) };
    } catch (err) {
      throw new StoreUnavailableError(
        `RedisStore.settle failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  async release(req: ReleaseRequest): Promise<void> {
    const nowMs = req.nowMs ?? Date.now();
    try {
      const hasLocal = this.reservationBuckets.has(req.reservationId);
      const meta = hasLocal ? null : await this.loadReservationMeta(req.reservationId);
      const keyPairs = await this.resolveBucketKeyPairs(
        req.reservationId,
        undefined,
        nowMs,
        meta?.sliceTrack,
      );
      const keys = [this.idemKey(meta?.idempotencyKey), this.resKey(req.reservationId), ...keyPairs];

      await this.client.eval(
        RELEASE_LUA,
        keys.length,
        ...keys,
        req.reservationId,
        this.defaultIdemTtlMs,
      );
      this.reservationBuckets.delete(req.reservationId);
    } catch (err) {
      throw new StoreUnavailableError(
        `RedisStore.release failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  async getReservation(reservationId: string, nowMs = Date.now()): Promise<ReservationRecord | undefined> {
    try {
      const GET_RES_STATE = `
        local meta = redis.call('GET', KEYS[1])
        local status = redis.call('HGET', KEYS[2], 'status') or ''
        local actual = redis.call('HGET', KEYS[2], 'actual') or '0'
        local amt = redis.call('HGET', KEYS[2], 'amount') or ''
        local ih = redis.call('HGET', KEYS[2], 'intentHash') or ''
        local ik = redis.call('HGET', KEYS[2], 'idemKey') or ''
        if not meta and status == '' then return nil end
        return cjson.encode({ meta = meta, status = status, actual = actual, amt = amt, ih = ih, ik = ik })
      `;
      const raw = await this.client.eval(GET_RES_STATE, 2, this.resMetaKey(reservationId), this.resKey(reservationId));
      if (!raw) return undefined;
      const parsed = JSON.parse(String(raw)) as {
        meta?: string | null;
        status?: string;
        actual?: string;
        amt?: string;
        ih?: string;
        ik?: string;
      };
      const meta = parsed.meta ? (JSON.parse(parsed.meta) as {
        agentId?: string;
        currency?: string;
        amountMicro?: string;
        intentHash?: string;
        idempotencyKey?: string;
        expiresAtMs?: number;
        metadata?: ReservationMetadata;
      }) : null;

      let status = (parsed.status || "") as ReservationRecord["status"] | "";
      const expiresAtMs = meta?.expiresAtMs ?? nowMs;
      if (!status) {
        status = expiresAtMs <= nowMs ? "RELEASED" : "RESERVED";
      } else if (status === "RESERVED" && meta?.expiresAtMs !== undefined && meta.expiresAtMs <= nowMs) {
        status = "RELEASED";
      }

      return {
        reservationId,
        status,
        amountMicro: BigInt(meta?.amountMicro ?? (parsed.amt || "0")),
        actualMicro: BigInt(parsed.actual || "0"),
        currency: meta?.currency ?? "USD",
        intentHash: meta?.intentHash ?? parsed.ih ?? "",
        idempotencyKey: meta?.idempotencyKey ?? (parsed.ik || undefined),
        agentId: meta?.agentId ?? meta?.metadata?.agentId,
        expiresAtMs,
        metadata: meta?.metadata,
      };
    } catch (err) {
      throw new StoreUnavailableError(
        `RedisStore.getReservation failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  async healthCheck(): Promise<StoreHealthStatus> {
    try {
      if (this.client.ping) {
        await this.client.ping();
      } else {
        await this.client.eval(`return redis.call('PING')`, 0);
      }
      return { ok: true, store: "redis" };
    } catch (err) {
      return {
        ok: false,
        store: "redis",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async markAmbiguous(req: MarkAmbiguousRequest): Promise<void> {
    const keys = [this.idemKey(req.receipt.idempotencyKey), this.resKey(req.reservationId)];
    try {
      await this.client.eval(
        AMBIGUOUS_LUA,
        keys.length,
        ...keys,
        req.reservationId,
        JSON.stringify(req.receipt),
        this.defaultIdemTtlMs,
      );
    } catch (err) {
      throw new StoreUnavailableError(
        `RedisStore.markAmbiguous failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  async reconcile(req: ReconcileRequest): Promise<void> {
    const GET_RES_ID = `
      local raw = redis.call('GET', KEYS[1])
      if not raw then return '' end
      local idem = cjson.decode(raw)
      return idem.reservationId or ''
    `;
    const resId = String(await this.client.eval(GET_RES_ID, 1, this.idemKey(req.idempotencyKey)));
    if (req.resolution === "RELEASED" && resId) {
      await this.release({ reservationId: resId, reason: "manual_reconcile", nowMs: req.nowMs });
    } else if (req.resolution === "COMMITTED" && resId && req.receipt) {
      await this.settle({
        reservationId: resId,
        actualAmountMicro: req.actualAmountMicro ?? BigInt(req.receipt.reservedMicro),
        receipt: req.receipt,
        nowMs: req.nowMs,
      });
    }
  }

  async getUsage(bucketKey: string, window: WindowUnit = "day", nowMs = Date.now()): Promise<BucketUsage> {
    const { windowStartMs } = getWindowBounds(window, nowMs);
    const sKey = this.bucketSliceKey(bucketKey, window, windowStartMs);
    const LUA = `
      local spent = redis.call('HGET', KEYS[1], 'spent') or '0'
      local reserved = redis.call('HGET', KEYS[1], 'reserved') or '0'
      local count = redis.call('HGET', KEYS[1], 'count') or '0'
      return { spent, reserved, count }
    `;
    const res = (await this.client.eval(LUA, 1, sKey)) as [string, string, string];
    return {
      spentMicro: BigInt(res[0] ?? "0"),
      reservedMicro: BigInt(res[1] ?? "0"),
      count: Number(res[2] ?? "0"),
    };
  }

  async checkIdempotency(idempotencyKey: string, intentHash: string): Promise<ReserveOutcome | null> {
    const LUA = `
      local raw = redis.call('GET', KEYS[1])
      if not raw then return nil end
      local idem = cjson.decode(raw)
      if idem.state == 'COMMITTED' then
        if idem.intentHash ~= ARGV[1] then
          return cjson.encode({ ok = false, code = 'IDEMPOTENCY_CONFLICT', idempotencyState = 'COMMITTED' })
        end
        return cjson.encode({
          ok = false,
          code = 'ALREADY_COMMITTED',
          originalReceiptId = idem.receiptId or idem.reservationId or 'unknown',
          cachedReceipt = idem.receipt
        })
      elseif idem.state == 'IN_FLIGHT' then
        if idem.intentHash ~= ARGV[1] then
          return cjson.encode({ ok = false, code = 'IDEMPOTENCY_CONFLICT', idempotencyState = 'IN_FLIGHT' })
        end
        return cjson.encode({ ok = false, code = 'IN_FLIGHT_DUPLICATE', idempotencyState = 'IN_FLIGHT' })
      elseif idem.state == 'AMBIGUOUS' then
        return cjson.encode({ ok = false, code = 'AMBIGUOUS_LOCKED', idempotencyState = 'AMBIGUOUS' })
      end
      return nil
    `;
    const raw = await this.client.eval(LUA, 1, this.idemKey(idempotencyKey), intentHash);
    if (!raw) return null;
    return JSON.parse(String(raw)) as ReserveOutcome;
  }

  async setKillSwitch(
    scope: string,
    active: boolean,
    opts?: { reason?: string; updatedBy?: string; nowMs?: number },
  ): Promise<KillSwitchRecord> {
    const record: KillSwitchRecord = {
      scope,
      active,
      ...(opts?.reason ? { reason: opts.reason } : {}),
      ...(opts?.updatedBy ? { updatedBy: opts.updatedBy } : {}),
      updatedAtMs: opts?.nowMs ?? Date.now(),
    };
    const SET_KILL = `
      if ARGV[1] == '1' then
        redis.call('SET', KEYS[1], ARGV[2])
        redis.call('SADD', KEYS[2], ARGV[3])
      else
        redis.call('DEL', KEYS[1])
        redis.call('SREM', KEYS[2], ARGV[3])
      end
      return 1
    `;
    await this.client.eval(
      SET_KILL,
      2,
      this.killKey(scope),
      this.killIndexKey(),
      active ? "1" : "0",
      JSON.stringify(record),
      scope,
    );
    return record;
  }

  async listKillSwitches(): Promise<readonly KillSwitchRecord[]> {
    const LIST_KILL = `
      local scopes = redis.call('SMEMBERS', KEYS[1])
      local out = {}
      for _, s in ipairs(scopes) do
        local raw = redis.call('GET', ARGV[1] .. ':kill:' .. s)
        if raw then table.insert(out, raw) end
      end
      return out
    `;
    const raws = (await this.client.eval(LIST_KILL, 1, this.killIndexKey(), this.prefix)) as string[];
    return (raws ?? []).map((r) => JSON.parse(r) as KillSwitchRecord);
  }

  async createApproval(req: CreateApprovalRequest): Promise<ApprovalRecord> {
    const nowMs = req.nowMs ?? Date.now();
    const record: ApprovalRecord = {
      approvalId: req.approvalId,
      intentHash: req.intentHash,
      ...(req.agentId ? { agentId: req.agentId } : {}),
      action: req.action,
      rail: req.rail,
      amountMicro: req.amountMicro.toString(10),
      currency: req.currency,
      ...(req.recipient ? { recipient: req.recipient } : {}),
      status: "PENDING",
      createdAtMs: nowMs,
      expiresAtMs: nowMs + req.ttlMs,
      ...(req.facts ? { facts: redactValue(req.facts) as Record<string, unknown> } : {}),
    };
    const CREATE_APPR = `
      redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]))
      redis.call('ZADD', KEYS[2], tonumber(ARGV[3]), ARGV[4])
      return 1
    `;
    await this.client.eval(
      CREATE_APPR,
      2,
      this.approvalKey(record.approvalId),
      this.approvalIndexKey(),
      JSON.stringify(record),
      Math.max(60_000, req.ttlMs + 86_400_000),
      nowMs,
      record.approvalId,
    );
    return record;
  }

  async getApproval(approvalId: string, nowMs = Date.now()): Promise<ApprovalRecord | undefined> {
    const GET_APPR = `
      local raw = redis.call('GET', KEYS[1])
      if not raw then return nil end
      local a = cjson.decode(raw)
      if (a.status == 'PENDING' or a.status == 'APPROVED') and tonumber(a.expiresAtMs) <= tonumber(ARGV[1]) then
        a.status = 'EXPIRED'
        local updated = cjson.encode(a)
        redis.call('SET', KEYS[1], updated, 'KEEPTTL')
        return updated
      end
      return raw
    `;
    const raw = await this.client.eval(GET_APPR, 1, this.approvalKey(approvalId), nowMs);
    return raw ? (JSON.parse(String(raw)) as ApprovalRecord) : undefined;
  }

  async decideApproval(req: DecideApprovalRequest): Promise<ApprovalRecord> {
    const nowMs = req.nowMs ?? Date.now();
    const DECIDE_APPR = `
      local raw = redis.call('GET', KEYS[1])
      if not raw then return cjson.encode({ err = 'APPROVAL_NOT_FOUND' }) end
      local a = cjson.decode(raw)
      if (a.status == 'PENDING' or a.status == 'APPROVED') and tonumber(a.expiresAtMs) <= tonumber(ARGV[1]) then
        a.status = 'EXPIRED'
        redis.call('SET', KEYS[1], cjson.encode(a), 'KEEPTTL')
        return cjson.encode({ err = 'APPROVAL_EXPIRED' })
      end
      if a.status ~= 'PENDING' then
        return cjson.encode({ err = 'INVALID_STATE', status = a.status })
      end
      a.status = ARGV[2]
      a.decidedAtMs = tonumber(ARGV[1])
      if ARGV[3] ~= '' then a.decidedBy = ARGV[3] end
      if ARGV[4] ~= '' then a.reason = ARGV[4] end
      local updated = cjson.encode(a)
      redis.call('SET', KEYS[1], updated, 'KEEPTTL')
      return updated
    `;
    const raw = String(
      await this.client.eval(
        DECIDE_APPR,
        1,
        this.approvalKey(req.approvalId),
        nowMs,
        req.decision,
        req.decidedBy ?? "",
        req.reason ?? "",
      ),
    );
    const parsed = JSON.parse(raw) as ApprovalRecord & { err?: string; status?: string };
    if (parsed.err === "APPROVAL_NOT_FOUND") {
      throw new GarditError("APPROVAL_NOT_FOUND", `Approval "${req.approvalId}" does not exist.`);
    }
    if (parsed.err === "APPROVAL_EXPIRED") {
      throw new GarditError("APPROVAL_EXPIRED", `Approval "${req.approvalId}" has already expired.`);
    }
    if (parsed.err === "INVALID_STATE") {
      throw new GarditError(
        "INTERNAL_GUARD_ERROR",
        `Approval "${req.approvalId}" cannot transition from ${parsed.status} to ${req.decision}.`,
      );
    }
    return parsed;
  }

  async listApprovals(status?: ApprovalStatus, nowMs = Date.now()): Promise<readonly ApprovalRecord[]> {
    const LIST_APPR = `
      local ids = redis.call('ZREVRANGE', KEYS[1], 0, 199)
      local out = {}
      for _, id in ipairs(ids) do
        local raw = redis.call('GET', ARGV[1] .. ':appr:' .. id)
        if raw then
          local a = cjson.decode(raw)
          if (a.status == 'PENDING' or a.status == 'APPROVED') and tonumber(a.expiresAtMs) <= tonumber(ARGV[2]) then
            a.status = 'EXPIRED'
            raw = cjson.encode(a)
            redis.call('SET', ARGV[1] .. ':appr:' .. id, raw, 'KEEPTTL')
          end
          table.insert(out, raw)
        end
      end
      return out
    `;
    const raws = (await this.client.eval(
      LIST_APPR,
      1,
      this.approvalIndexKey(),
      this.prefix,
      nowMs,
    )) as string[];
    const all = (raws ?? []).map((r) => JSON.parse(r) as ApprovalRecord);
    return status ? all.filter((a) => a.status === status) : all;
  }
}
