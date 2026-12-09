# Stripe Refund Agent (TypeScript Starter)

Run a standalone AI refund agent backed by a self-hosted **Gardit Control Plane**, PostgreSQL, and Redis in under 60 seconds.

Default starter policy seeded declaratively in [`docker-compose.yml`](./docker-compose.yml):

- **Under `$50.00`:** Auto-authorized & settled atomically (with duplicate `idempotencyKey` replay protection).
- **`$50.01` to `$200.00`:** Paused cleanly (`HTTP 202` / `ApprovalRequiredError`) in the **Approval Queue** (zero budget held while waiting).
- **Over `$200.00`:** Blocked immediately by `CHECK_03_PER_ACTION_CEILING`.
- **Daily Agent Cap:** `$500.00` / `100` calls per day across all tools for `agent:refund-agent`.

No Stripe account is required (`MOCK_STRIPE=true` by default). Set `MOCK_STRIPE=false` and `STRIPE_SECRET_KEY=sk_test_...` in `.env` whenever you want to hit real Stripe Test Mode.

---

## 60-Second Setup

```bash
npx degit soltrix-studios/gardit/examples/stripe-refund-agent-ts gardit-stripe-demo
cd gardit-stripe-demo
cp .env.example .env
npm install
docker compose up -d
```

Wait ~5 seconds for Postgres, Redis, and `ghcr.io/soltrix-studios/gardit:latest` to report healthy, then open the Control Plane Web UI at **http://127.0.0.1:8080** (`GARDIT_ADMIN_PASSWORD`: `gardit-dev-admin`).

---

## 3-Step "Run & Break It" Walkthrough

### Interactive Mode (Approve via Web Dashboard or curl)

```bash
npm run demo
```

1. **Auto-Pass & Replay Protection:** Issues a `$25.00` refund (`COMMITTED`), then attempts a duplicate retry on the same invoice (`GarditReplayError`).
2. **Approval Queue Hold & Resume:** Issues a `$120.00` refund (`ApprovalRequiredError`), pauses while polling `GET /v1/approvals/:id`, and resumes automatically the moment you click **Approve** in `http://127.0.0.1:8080`.
3. **Ceiling & Kill Switch Trip:** Attempts a `$250.00` refund (blocked by `CHECK_03_PER_ACTION_CEILING`), flips the per-agent Emergency Kill Switch (`agent:refund-agent`), verifies even a `$10.00` refund is blocked (`KillSwitchActiveError`), and resets the switch cleanly.

### Automated CI / Non-Interactive Mode

```bash
npm run demo:auto
```

---

## Single Refund CLI

```bash
npm start -- --invoice inv_900 --customer cus_alice --cents 3500
```

## Real Stripe Test Mode

Edit `.env`:

```env
MOCK_STRIPE=false
STRIPE_SECRET_KEY=sk_test_your_test_key
```

`src/stripe.ts` forwards `idempotencyKey` to `POST https://api.stripe.com/v1/refunds` and explicitly rejects `sk_live_` keys unless `ALLOW_LIVE_STRIPE=true`.
