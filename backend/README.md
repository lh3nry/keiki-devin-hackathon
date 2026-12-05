# Group Fund Backend

Express + TypeScript backend for the Group Fund Agent. Handles Stripe test-mode payments and webhooks, off-chain member accounting and weighted governance, Keiki webhook tool routes and agent notices, and `viem` transactions against the Sepolia DeFi contracts (`FundVault`, `YieldDistributor`, `MockStablecoin`).

## Quick Start

```bash
cd backend
npm install
cp .env.example .env
```

### Run locally (mock chain & mock Stripe — no API keys needed)

```bash
CHAIN_MODE=mock STRIPE_MODE=mock npm run dev
```

### Run locally with real Stripe test mode + Sepolia

Fill in `STRIPE_SECRET_KEY` (`sk_test_...`), `STRIPE_WEBHOOK_SECRET` (`whsec_...`), `SEPOLIA_RPC_URL`, `RELAYER_PRIVATE_KEY`, and `KEIKI_*` in `.env`, then:

```bash
npm run dev
```

Forward Stripe test webhooks locally with the Stripe CLI:

```bash
stripe listen --forward-to http://localhost:3000/stripe/webhook
```

### Build & Test

```bash
npm run typecheck
npm run build
npm test
npm start
```

---

## HTTP Routes

### Health & Stripe Redirects

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Service status, active `db`, `chain_mode`, `stripe_mode`, and integration readiness |
| `GET` | `/stripe/success` | Minimal HTML confirmation page for Stripe Checkout `success_url` |
| `GET` | `/stripe/cancel` | Minimal HTML cancellation page for Stripe Checkout `cancel_url` |

### Stripe Webhook

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/stripe/webhook` | Raw-body Stripe webhook (`stripe-signature` verified via `STRIPE_WEBHOOK_SECRET`, idempotent on `event.id`) |

Handled Stripe events:
- `checkout.session.completed` (only when `payment_status === "paid"`) & `checkout.session.async_payment_succeeded`: marks `PaymentRequest` completed, records a `settled` `Payment`, sends Keiki notice.
- `checkout.session.expired`: marks `PaymentRequest` expired, notifies agent.
- `charge.refunded`: marks `Payment` refunded; if already allocated, reduces the member's `principalMicroUsdc` by the refunded amount; notifies agent.
- `charge.dispute.created` / `charge.dispute.closed`: marks `Payment` disputed; restores previous status (`allocated` or `settled`) if dispute is `won`; notifies agent.

> Live Stripe keys (`sk_live_*`) are explicitly rejected on startup — test mode only.

### Keiki Tool Routes (`POST /tools/*`)

All `/tools/*` endpoints verify `KEIKI_WEBHOOK_SECRET` (if set) via `x-keiki-secret` / `Authorization: Bearer <secret>`, `x-orchid-api-key` (matching `KEIKI_API_KEY`), or HMAC-SHA256 `x-keiki-signature` (timestamped `x-keiki-timestamp` + `${ts}.${rawBody}` with 5-minute replay window, or raw body).

Pass `ctx.agentId`, `agent_id`, or `x-keiki-agent-id` when sharing one backend across multiple Keiki agents (Group Fund, Group Trip, Secret Santa) so Stripe settlement notices route back to the agent that created the Checkout link.

Request bodies accept either the Keiki webhook envelope:
```json
{
  "ctx": { "agentId": "58766042-...", "channel": { "userId": "alice", "conversationId": "tg:group1", "userName": "Alice" } },
  "input": { "amount_cents": 2000 }
}
```
or flat fields (`sender_id`, `conversation_id`, `display_name`, `agent_id`, plus tool arguments) / headers (`x-keiki-sender-id`, `x-keiki-conversation-id`, `x-keiki-agent-id`).

| Route | Input | Purpose |
| --- | --- | --- |
| `POST /tools/create_contribution_link` | `{ amount_cents }` | Creates a 24h Stripe Checkout link (`MIN_CONTRIBUTION_CENTS`..`MAX_CONTRIBUTION_CENTS`, default `$1`–`$10,000`) |
| `POST /tools/update_payment_method` | `{}` | Returns a Stripe Billing Portal URL for the sender |
| `POST /tools/list_pending_payments` | `{}` | Lists `settled` (unallocated) Group Fund payments for the conversation |
| `POST /tools/allocate_pending_payments` | `{}` | Mints mock USDC 1:1 (`cents * 10^4` at 6 decimals), deposits into `FundVault`, reconciles pre-deposit yield, credits member principals |
| `POST /tools/send_payout` | `{ person \| recipient, amount_cents, to_address?, confirmed? }` | Previews (`confirmed: false`) or withdraws USDC from `FundVault.withdraw` and updates member balances |
| `POST /tools/get_fund_state` | `{ harvest?: boolean }` | Returns pool total, member principals/yields/weights, requester share, and NAV; pass `harvest: true` to harvest onchain first |
| `POST /tools/harvest_yield` | `{}` | Calls `FundVault.harvest()` and distributes accrued yield pro-rata across members |
| `POST /tools/get_vault_state` | `{}` | Reads `FundVault` allocations/positions and `YieldDistributor` simulated APRs & pending yield |
| `POST /tools/propose_reallocation` | `{ targets, rationale, deadline_hours? }` | Creates a proposal after validating allowlist, sum = `10000` bps, and `MAX_WEIGHT_SHIFT_BPS` |
| `POST /tools/record_vote` | `{ proposal_id, support }` | Records the authenticated sender's own weighted vote; auto-marks `passed` and notifies Keiki when `yes >= thresholdBps` |
| `POST /tools/execute_reallocation` | `{ proposal_id }` | Executes a `passed` proposal onchain (`setWeights` + `rebalance`) and reconciles pre-rebalance yield |
| `POST /tools/set_mock_apy` | `{ symbol \| strategy \| vault, apr_bps }` | Admin-only (`ADMIN_SENDER_IDS`) demo knob calling `YieldDistributor.setApr` |
| `POST /tools/get_group` | `{ name?, members? }` | Reads or initializes the conversation's roster (shared across Fund, Trip, Secret Santa) |
| `POST /tools/get_balances` | `{}` | Combined Group Fund balance, Secret Santa pool balance, Group Trip net balances, and payment history |
| `POST /tools/split_expense` | `{ description, paidBy, amountCents, participants }` | Records an equal cent-accurate split for Group Trip expenses |
| `POST /tools/draw_secret_santa` | `{ budgetCents }` | Draws private derangement Secret Santa pairings (returns budget and participant count only) |
| `POST /tools/request_payment` | `{ person, amountCents, pool?, collect?, confirmed? }` | Previews (`confirmed: false`) or creates a Stripe Checkout link for Fund, Group Trip reimbursements, or Secret Santa pool collections (auto-credits Santa pool on Stripe settlement) |
| `POST /tools/purchase_gift` | `{ person, item, amountCents, confirmed? }` | Previews or records a Secret Santa gift purchase against the settled Santa pool and per-recipient budget |

### Example `curl` Flow (Mock Mode)

```bash
# 1. Health check
curl http://localhost:3000/health

# 2. Create a $20 contribution link
curl -X POST http://localhost:3000/tools/create_contribution_link \
  -H "Content-Type: application/json" \
  -d '{"sender_id":"alice","conversation_id":"tg:demo","display_name":"Alice","amount_cents":2000}'

# 3. Check fund state (with harvest-first)
curl -X POST http://localhost:3000/tools/get_fund_state \
  -H "Content-Type: application/json" \
  -d '{"sender_id":"alice","conversation_id":"tg:demo","harvest":true}'
```

---

## Off-Chain Accounting Model

`FundVault` holds the group's single aggregate onchain position; per-member principal, accrued yield, and voting weights live in the backend database:

- **1:1 Mint Invariant:** Every settled payment of `amountCents` mints exactly `BigInt(amountCents) * 10_000n` micro-USDC (6 decimals).
- **Harvest-First & NAV Watermark:** `FundVault.deposit()` and `rebalance()` harvest first, and Curve swap fees can make post-deposit NAV slightly lower than contributed principal. The backend stores `lastOnchainNavMicroUsdc` after every onchain mutation so yield accrued before the next op (`valueBefore - lastOnchainNav`) or during an explicit `harvest()` (`valueAfter - valueBefore`) is split pro-rata across active members by `(principal + accruedYield)` without losing yield to swap-fee offsets.
- **Weighted Governance:** Voting power is proportional to each member's `(principal + accruedYield)`. Proposals require `PROPOSAL_THRESHOLD_BPS` (default `5100` = 51%) of total fund weight to pass; `execute_reallocation` rejects any proposal not in `"passed"` status.

---

## Database Interface (`src/db/`)

All storage access goes through the async `Database` interface in `src/db/interface.ts`.

- **Default driver (`DB_DRIVER=json`):** `JsonFileDatabase` (`src/db/json-db.ts`) persists to `DB_FILE_PATH` (default `./data/db.json`) with zero native dependencies, using an in-process write queue and atomic temp-file rename.
- **Swapping to Postgres/SQLite later:** Implement `Database` in a new adapter file and register it in `createDatabase()` (`src/db/index.ts`).

---

## Deploying to Render (Free Tier)

The repo includes a root `render.yaml` Blueprint configured for Render's free Node web service:

- **Root Directory:** `backend`
- **Build Command:** `npm install && npm run build`
- **Start Command:** `npm start`
- **Health Check:** `/health`

Set the secret env vars (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `KEIKI_API_KEY`, `KEIKI_AGENT_ID`, `KEIKI_WEBHOOK_SECRET`, `SEPOLIA_RPC_URL`, `RELAYER_PRIVATE_KEY`, `PUBLIC_BASE_URL`, plus `FUND_VAULT_ADDRESS` / `YIELD_DISTRIBUTOR_ADDRESS` / `USDC_ADDRESS` / `USDC_VAULT_ADDRESS` if `contracts/deployments/sepolia.json` is not in the deploy root) in the Render dashboard.

> Note: Render's free tier has an ephemeral filesystem across deploys/restarts. The JSON file store works out of the box for demos; swap `DB_DRIVER` to a hosted Postgres adapter when persistence across restarts is needed.
