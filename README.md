# Group Fund Agent — Proposal

An agent that runs a shared investment fund for a group chat. Members ask to invest ("I want to put in $20"), the agent sends them a Stripe payment link, and every settled payment becomes funds onchain 1:1. Those funds go into a central `FundVault` that spreads them by weight across three Yearn V3 vaults (mock USDC, USDT, USDS), swapping through a Curve pool. The agent watches yields and proposes reallocations, members vote in the chat with votes weighted by contribution, and the change runs onchain only after the vote passes the threshold.

**Keiki** ([onkeiki.com](https://onkeiki.com)) is the interface layer: group chat, polls, approvals, memory and the agent loop.
**Stripe** (test mode) handles payments.
**Yearn V3** and **Curve StableSwap-NG** on **Sepolia** handle allocation, using mock stablecoins and simulated yield.

The work splits into three areas:

| Area | Owns | Section |
| --- | --- | --- |
| **Backend** | Stripe, webhooks, ledger, tool HTTP API, chain relayer, Keiki notices | [§4](#4-backend) |
| **Agentic** | Keiki agent: prompt, tools, group chat, polls, loops, approvals, evals | [§5](#5-agentic) |
| **DeFi** | Mock stablecoins, Yearn vaults, yield distributor, Curve pool, FundVault | [§6](#6-defi) |

> **Status**
> - **DeFi:** contracts built, tested locally and deployed on Sepolia ([§6](#6-defi), addresses in `contracts/deployments/sepolia.json`). There is no governance contract: proposals and votes live in the backend DB.
> - **Agentic:** Keiki agent "FundManager" exists, with the group fund steward prompt (`agent/system-prompt.md`) and group chats on. It has no tools yet.
> - **Backend:** Express + TypeScript service (`backend/`), generic `Database` interface + atomic JSON file store, Stripe test-mode Checkout/Portal/webhooks, off-chain accounting & governance, `viem` chain client, and Render Blueprint (`render.yaml`) are implemented and tested (21/21). The Stripe → Sepolia flow (Checkout → webhook → mint + `FundVault.deposit`) has been run end to end locally with `stripe listen`. See [§4](#4-backend) and [`backend/README.md`](backend/README.md).
>
> Each area has a checklist: [Backend](#47-checklist), [Agentic](#54-checklist), [DeFi](#65-checklist).

---

## 1. What we checked

| Question | Answer (from docs, Dec 2026) | Consequence |
| --- | --- | --- |
| Does Keiki do Stripe? | Keiki **Payments** ([docs](https://onkeiki.com/docs/payments.md)) runs on Grosso, which sits on Stripe Connect. The agent sends `payments_request` links, but settlement webhooks go Grosso → Keiki and notify only the **agent**. It also needs business onboarding and identity verification. | We use **our own Stripe (test mode)**. Stripe webhooks go to **our backend**, which needs them to mint onchain. |
| Can an outside event trigger the agent? | Yes. `POST /api/v1/developer/agents/:agentId/notice` with `{ text, phone }` starts a turn in an existing conversation. The text is for the agent and is never shown verbatim ([agent-api](https://onkeiki.com/docs/agent-api.md#notices-from-your-server)). | Stripe paid → backend → **notice** → the agent decides what to do. |
| Custom tools? | Webhook tools (`executionType: "webhook"`, `webhookUrl`) or SDK `defineTool` (`@onkeiki/agents`). Tools can be gated with `policy: { approval: "ask" }` ([actions](https://onkeiki.com/docs/actions.md)). | All fund operations are backend webhook tools. Onchain execution is a governed action. |
| Group chats, private links, polls? | `features.groupChats` works on Telegram and iMessage. `send_direct_message` sends something only the person being answered can read. `ask_question` sends native polls on iMessage (numbered text elsewhere), and group votes keep each member's identity ([cloud-agents#group-chats](https://onkeiki.com/docs/cloud-agents.md), [channels](https://onkeiki.com/docs/channels.md)). | Payment links go out by DM, and votes are taken in the group. |
| Scheduled observation? | Agents have scheduled **loops** (`agents.get_loops`, runs, pause/resume) and SDK cron alerts. | A yield check runs every N hours. |
| Yearn V3 on Sepolia? | Checked with `eth_getCode`. **v3.1.0** `VaultFactory` `0x310aC28ACF5E514abDbFF9Ab25e21f1bfe22bcAC` and `TokenizedStrategy` `0x310f5Db015E9d6E542fd41bd4542640790791e76` are deployed. v3.1.1 is **not**. The address provider `0x775F09d6…653c`, Role Manager Factory `0xca12459a…e5Ce` and APR Oracle `0x1981AD9F…aF92` are also present. | Use the v3.1.0 factory. Develop locally against a Sepolia fork (`npx hardhat node --fork $SEPOLIA_RPC_URL`). |

---

## 2. Architecture

```
 ┌───────────── Group chat (Telegram / iMessage) ─────────────┐
 │ "I want to invest $20"   ◄── DM'd pay link, recaps, polls   │
 └──────────────────────────────┬──────────────────────────────┘
                                │                         AGENTIC
                     ┌──────────▼───────────┐
                     │  Fund Agent (Keiki)  │  prompt + tools + loop
                     └──────────┬───────────┘
          webhook tool calls    │      ▲  notices (paid, vote passed, APY moved)
                     ┌──────────▼──────┴────┐                 BACKEND
   Stripe Checkout ◄─┤  Fund Backend (TS)   │◄── Stripe webhooks
   Customer Portal   │  ledger, tools API,  │
                     │  relayer, indexer    │
                     └──────────┬───────────┘
                                │ viem                       DEFI
          ┌─────────────────────▼──────────────────────────────┐
          │  mock USDC ──► FundVault (weights, harvest-first)  │
          │                 │ deposit / rebalance / withdraw   │
          │                 ├──► Curve 3-pool (USDC/USDT/USDS) │
          │                 ▼                                  │
          │   Yearn V3 vaults (v3.1.0 factory, unlock time 0)  │
          │     ├─ yvUSDC ◄─┐                                  │
          │     ├─ yvUSDT ◄─┼─ YieldDistributor (APR knobs,    │
          │     └─ yvUSDS ◄─┘   mint + process_report)         │
          └────────────────────────────────────────────────────┘
```

**Agentic, not a workflow:** the backend and contracts only *enforce* rules: the 1:1 mint, harvest-before-balance-change, the vote threshold and the maximum shift per proposal (all checked in the backend). The agent *decides*. It chooses when to allocate, whether a yield change is worth a proposal, how to explain it, when to nudge voters, and how to answer free-form questions. Events reach it as notices or loop runs, and it picks its own tools.

---

## 3. End-to-end flows

Each step is tagged with the area that owns it.

### 3.1 "I want to invest $20" → payment link → allocation

| # | Step | Area |
| --- | --- | --- |
| 1 | A member writes in the group: "I want to invest $20". | — |
| 2 | The agent confirms the amount and calls `create_contribution_link({ amount_cents: 2000 })`. | Agentic |
| 3 | The backend verifies Keiki's request, resolves the sender to a member, and creates a Stripe Checkout Session (`mode: "payment"`, `metadata: { member_id, conversation_id, request_id }`). It stores a `payment_requests` row and returns `{ url, request_id }`. | Backend |
| 4 | The agent sends the link with `send_direct_message`, so only the payer sees it, and posts "Sent you a $20 link" in the group. | Agentic |
| 5 | The member pays. Stripe sends `checkout.session.completed` to `POST /stripe/webhook`. | Backend |
| 6 | The backend verifies the signature, then marks the payment `settled`, keyed on the event id so it runs at most once. | Backend |
| 7 | The backend calls `POST /agents/:id/notice` with `{ phone: "<group conversation id>", text: "Payment cs_… $20 from <member> settled" }`. | Backend |
| 8 | The agent wakes, checks `list_pending_payments`, and decides whether to allocate now or batch. It then calls `allocate_pending_payments()`. | Agentic |
| 9 | The backend (deployer key) mints 20 mock USDC (6 decimals) and calls `FundVault.deposit(20e6)`. | Backend → DeFi |
| 10 | `FundVault` harvests first, swaps through Curve and deposits into the three Yearn vaults by weight, emitting `Deposited(valueBefore, valueAfter)`. The backend books the harvest yield to existing members, then issues the payer shares at the post-harvest NAV per share. | DeFi → Backend |
| 11 | The backend indexer records the tx. The tool returns `{ tx_hash, new_weight_bps, pool_total }`. | Backend |
| 12 | The agent posts a recap in the group: the pool size, the member's share, and the allocation, with an explorer link. | Agentic |

Edge cases: an expired or abandoned Checkout gets a nudge from the agent after N hours. A refund or dispute sends a notice, and the agent explains it. Card changes go through `update_payment_method`, which returns a Stripe Customer Portal link.

### 3.2 Observe → propose → vote → execute

| # | Step | Area |
| --- | --- | --- |
| 1 | A Keiki loop (every 6 h) or a backend cron notice wakes the agent. | Agentic / Backend |
| 2 | The agent calls `get_vault_state()`. The backend harvests, then reads `FundVault.positions()`, the weights and each vault's APR from `YieldDistributor.yieldOf`. | Agentic → Backend → DeFi |
| 3 | If the agent judges the gain worthwhile, it calls `propose_reallocation({ targets, rationale })`. The backend stores the proposal in the DB (targets, deadline, snapshot of member weights). | Agentic → Backend |
| 4 | The agent posts a poll with `ask_question`: "Move 30% from B (3.1%) to A (7.8%)? Yes / No". | Agentic |
| 5 | Each vote arrives with the voter's identity. The agent calls `record_vote`, and the backend records it, weighted by the member's shares. | Agentic → Backend |
| 6 | Votes are tallied by weight. When `yes ≥ 51%`, or the deadline passes, the backend sees it and sends a notice. | Backend |
| 7 | The agent calls `execute_reallocation` (a governed action, `approval: "ask"`). After approval, the backend re-checks the tally and the deployer key calls `FundVault.setWeights(...)` then `rebalance()`, which harvests first. | Agentic → Backend → DeFi |
| 8 | The agent posts the result with tx links. | Agentic |

### 3.3 Relay from a 1:1 chat to the group

A member texts the agent one-to-one, for example "tell the group I'm adding $50 next week". The agent passes that on in the group.

| # | Step | Area |
| --- | --- | --- |
| 1 | In the 1:1 chat, the agent confirms what to pass on and calls `relay_to_group({ text })`. | Agentic |
| 2 | The backend resolves the sender to a member and looks up `members.group_conversation_id`. That id is saved from the iMessage group chat ID in tool context whenever the member uses a tool in the group. The backend refuses unknown senders, members with no known group, empty text and text over 500 characters, and allows one relay per member per minute. | Backend |
| 3 | The backend sends a notice with `{ phone: "imsg:chat:<group chat id>", text: "Relay from <member name>, sent from their 1:1 chat: <text>" }`. | Backend |
| 4 | The tool returns the notice `outcome` (`ran`, `queued` or `unavailable`). The agent tells the member whether the message went through. | Backend → Agentic |
| 5 | In the group turn, the agent posts the message in its own words, credited to the member ("Henry asked me to pass on: …"). | Agentic |

The relay is sent from the agent's line, not as the member, and the agent rewrites it rather than quoting it word for word. A relayed message is only a message. A fund action it asks for ("move everything to C") still goes through the normal flow. A notice returns `unavailable` when a human has taken over the group, and Keiki does not resend a failed notice.

---

## 4. Backend

Implemented as an Express + TypeScript service in [`backend/`](backend/README.md) (`viem`, `stripe`, `zod`, Render free-tier `render.yaml`). It is the only component that holds secrets or signs transactions. See [`backend/README.md`](backend/README.md) for the full route table, `curl` examples, environment variables, accounting model, and Render deployment guide.

### 4.1 Stripe
- `createContributionCheckout(member, amount_cents)`: creates a 24 h Checkout Session with metadata (`member_id`, `conversation_id`, `request_id`), configurable min/max limits, and built-in `GET /stripe/success` and `GET /stripe/cancel` redirect pages.
- `POST /stripe/webhook`: verifies `stripe-signature` with `STRIPE_WEBHOOK_SECRET`, is idempotent on `event.id`, and handles `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`, and `charge.dispute.closed`.
- Stripe Customer per member, plus a Customer Portal link (`update_payment_method`) for card changes.
- Test mode only (`sk_live_*` keys are rejected on startup); `STRIPE_MODE=mock` is supported for local dev.

### 4.2 Ledger (DB)
- Storage-agnostic async `Database` interface (`backend/src/db/interface.ts`) backed locally by `JsonFileDatabase` (`backend/src/db/json-db.ts`, zero-install atomic JSON file at `DB_FILE_PATH`, default `./data/db.json`) and swappable via `DB_DRIVER`.
- Stores `members` (with off-chain `principalMicroUsdc`, `accruedYieldMicroUsdc` and `swapCostMicroUsdc`), `paymentRequests`, `payments` (`settled` → `allocating` → `allocated`, or `refunded`/`disputed`), `allocations`, `proposals`, `votes`, `harvests`, `processedStripeEvents`, and `lastOnchainNavMicroUsdc`, the NAV watermark. Every harvest, deposit and rebalance measures yield from this watermark, so yield booked outside `FundVault` (a manual `YieldDistributor.setApr`, or anyone calling `YieldDistributor.harvest()`) is still credited to members.
- Swap-cost booking: each deposit credits paid principal and books the exact Curve swap cost (`minted − (valueAfter − valueBefore)` from `Deposited`) to the payers pro rata; rebalance losses are charged to members by balance. A member's total is principal + yield − swap cost, so member totals match `FundVault.totalValue()`.
- Planned for `relay_to_group` (§3.3): `members.group_conversation_id`, saved from group tool calls.

### 4.3 Tool API for Keiki
- `POST /tools/<name>` routes for all tools in §5.2 plus `POST /tools/harvest_yield`, verifying `KEIKI_WEBHOOK_SECRET` (header or HMAC-SHA256) and resolving `ctx.channel.userId` → member.
- Enforces business rules the agent can't override: 1:1 mint (`cents × 10⁴` micro-USDC), harvest before balance changes or earnings queries, sender-only weighted voting, weight allowlist/max-shift checks, and passed-vote gating on `execute_reallocation`.
- `allocate_pending_payments` claims the settled payments (`allocating`) before any chain call, so concurrent or retried calls cannot deposit twice. A deposit that provably did not land releases them; one sent with an unknown outcome keeps them claimed and returns 502 with the tx hash.
- Registered with Keiki as webhook tools (`executionType: "webhook"`).

### 4.4 Keiki notices
- `notifyAgent(conversationId, text)` → `POST /api/v1/developer/agents/:id/notice`. Sent when a payment settles, expires, is refunded/disputed, or when a proposal vote passes. Planned: a member relays a message from a 1:1 chat (§3.3).
- Needs `KEIKI_API_KEY` with `agents:write`.

### 4.5 Chain relayer
- `ChainClient` (`backend/src/services/chain.ts`): `ViemChainClient` wired to `FundVault`, `YieldDistributor`, and `MockStablecoin` (loaded from `contracts/deployments/sepolia.json` or env vars) using `RELAYER_PRIVATE_KEY` (can be the deployer key from root `.env`, which holds `MINTER_ROLE`, `OPERATOR_ROLE`, and `YieldDistributor` owner), plus `MockChainClient` (`CHAIN_MODE=mock`) for local dev/tests.
- Every write checks its receipt (`status === "success"`), so a reverted mint, deposit, harvest or rebalance is never booked.
- Demo APY changes are made by hand: call `YieldDistributor.setApr(vault, aprBps)` from the deployer key. `set_mock_apy` is disabled in production while `ADMIN_SENDER_IDS` is empty. Never deposit into or withdraw from `FundVault` outside the backend, or the ledger counts it as yield or loss.
- Governance is off-chain: proposals and votes are DB rows. `execute_reallocation` checks the tally (threshold, deadline, max shift), then sends `FundVault.setWeights` + `rebalance`.

### 4.6 Infra & Quick Start
- Render env vars: `NODE_ENV=production`, `PUBLIC_BASE_URL` (the service URL, assigned when the service is created), `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (from a Stripe dashboard endpoint for `<PUBLIC_BASE_URL>/stripe/webhook` with the six events below, not the `stripe listen` secret), `SEPOLIA_RPC_URL`, `RELAYER_PRIVATE_KEY`, `KEIKI_API_KEY`, `KEIKI_AGENT_ID`, `KEIKI_WEBHOOK_SECRET`. Contract addresses come from `contracts/deployments/sepolia.json`, or `FUND_VAULT_ADDRESS`, `YIELD_DISTRIBUTOR_ADDRESS` and `USDC/USDT/USDS_ADDRESS` + `_VAULT_ADDRESS` if that file is not found. The free plan wipes the JSON ledger on every deploy or restart.
- Render free-tier Blueprint in `render.yaml` (`rootDir: backend`, `buildCommand: npm install && npm run build`, `startCommand: npm start`, `healthCheckPath: /health`).
- `backend/.env.example` lists all configuration variables; for local development with Stripe/Keiki webhooks, use `stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.expired,charge.refunded,charge.dispute.created,charge.dispute.closed --forward-to localhost:3000/stripe/webhook` (newer Stripe CLIs require `--events`; set `STRIPE_WEBHOOK_SECRET` to the secret it prints) or `npx @onkeiki/cli dev --port <port>`.
- Run locally without API keys: `cd backend && npm install && CHAIN_MODE=mock STRIPE_MODE=mock npm run dev`.
- Run tests: `cd backend && npm run typecheck && npm run build && npm test` (21/21 passing).
- Implemented routes: `GET /health`, `GET /stripe/success`, `GET /stripe/cancel`, `POST /stripe/webhook`, and `POST /tools/{create_contribution_link,update_payment_method,list_pending_payments,allocate_pending_payments,get_fund_state,harvest_yield,get_vault_state,propose_reallocation,record_vote,execute_reallocation,set_mock_apy}`. See [`backend/README.md`](backend/README.md) for full schemas and `curl` examples.

### 4.7 Checklist
- [x] Service skeleton in `backend/` (Express + TypeScript, `viem`, generic `Database` interface + `JsonFileDatabase`), `backend/.env.example`, `render.yaml`
- [x] `chain.ts`: typed `viem` wrappers for `FundVault`, `YieldDistributor`, and `MockStablecoin` plus `contracts/deployments/sepolia.json` loader and `MockChainClient`
- [x] Relayer wallet via `RELAYER_PRIVATE_KEY` (works with the deployer key that holds all roles)
- [x] Stripe Checkout per contribution, with metadata (§4.1), contribution limits, and success/cancel pages
- [x] `POST /stripe/webhook`: raw-body signature check, idempotent on `event.id`, settled/async/expired/refund/dispute
- [x] Stripe Customer per member plus Customer Portal link (`update_payment_method`)
- [x] DB schema: members, payment_requests, payments, allocations, harvests, proposals, votes, processed_stripe_events, NAV watermark
- [x] Harvest-first accounting: exact NAV-delta yield splitting across Curve swap fees
- [x] Yield harvested outside `FundVault` (manual `setApr` for the demo) is booked from the NAV watermark
- [x] Swap-cost booking on deposits and rebalances, so member totals equal the vault value
- [x] `allocate_pending_payments`: mint USDC 1:1 then `FundVault.deposit`
- [x] Allocation safety: claim before chain call (no double deposit), receipt status checks on every write
- [x] Stripe webhook errors return 500 instead of crashing the process
- [x] End-to-end local test: Stripe test Checkout → `stripe listen` webhook → Sepolia mint + deposit
- [x] Demo deposit withdrawn from `FundVault` so every dollar in the vault belongs to a member
- [ ] Withdrawal / refund path through `FundVault.withdraw` (off-chain principal adjustment + notice done; onchain withdraw remaining)
- [x] Proposals table (targets, rationale, deadline, weight snapshot) and votes table (member, yes/no)
- [x] Tally by member share weight; threshold, deadline and max-shift checks
- [x] Execution: `FundVault.setWeights` + `rebalance` after a passed vote
- [x] Tool routes for every tool in §5.2 (plus `harvest_yield`), with Keiki request verification and sender → member
- [x] Keiki notices: payment settled/expired/refunded/disputed, vote passed
- [ ] `relay_to_group` (§3.3): save `group_conversation_id` from group tool calls, checks, rate limit, notice, return `outcome`
- [ ] Check that the notice endpoint accepts an `imsg:chat:<id>` group identity in `phone` (the docs only show E.164 numbers)
- [ ] Indexer for FundVault and YieldDistributor events
- [ ] Cron harvest so accrual is booked even when nobody acts
- [ ] Hosting on a public HTTPS URL for the demo: Render service created with env vars set; first deploy failed at startup (check Root Directory `backend`, build `npm install && npm run build`, start `npm start`), then add the Stripe webhook endpoint for the Render URL and set `STRIPE_WEBHOOK_SECRET`

---

## 5. Agentic

The Keiki agent lives in `agent/`. Its config is synced with `@onkeiki/agents` (`kit.sync()`) or `keiki.deploy_agent` with `external_ref: "group-fund"`.

### 5.1 Agent config
- **Harness:** Keiki-hosted, with backend webhook tools. Keiki runs the loop, memory and polls. If we later want our own model loop, we can switch to the external harness (AI SDK / Eve via `npx @onkeiki/cli init`) and keep the same tools.
- **Group chats:** `features.groupChats: true`, with Group replies set to *Mention*.
- **Channel:** iMessage group chat through Keiki works with the current agent (members link with the join code first). Telegram remains a free fallback.
- **System prompt:** the fund steward role, plus the rules it can never break. It never invents balances and always quotes tool output. It sends payment links only by DM. It never executes without a passed vote. It doesn't give financial advice, and it labels mock APYs as simulated. It harvests before any balance change and before answering "how much have I earned?". The current prompt is in `agent/system-prompt.md`.

### 5.2 Tools (implemented by Backend, used by Agentic)

| Tool | Purpose | Gate |
| --- | --- | --- |
| `create_contribution_link` | Stripe Checkout URL for an amount | allow |
| `update_payment_method` | Customer Portal URL | allow |
| `list_pending_payments` | Settled but not yet allocated | allow |
| `allocate_pending_payments` | Mint 1:1 + `FundVault.deposit` | allow (backend enforces 1:1) |
| `harvest_yield` | `FundVault.harvest`, book yield to members | allow |
| `get_fund_state` | Pool, members, weights, "my share" and earnings (harvests first) | allow |
| `get_vault_state` | Yearn vault positions, simulated APRs, weights | allow |
| `propose_reallocation` | Create a weights proposal | allow (backend enforces max shift) |
| `record_vote` | Cast the sender's weighted vote | allow (sender only) |
| `execute_reallocation` | `FundVault.setWeights` + `rebalance` | `approval: "ask"`, `approvalProof: "verified"` |
| `set_mock_apy` | `YieldDistributor.setApr` demo knob | admin scope only |
| `relay_to_group` | Pass a member's message from their 1:1 chat to their group (§3.3) | allow (sender's own group only; backend rate limit) |

Keiki built-ins used: `send_direct_message`, `ask_question`.

### 5.3 Behaviours to design and evaluate
- **Intent handling:** parse "invest 20" / "put in another fifty", confirm the amount, and handle ambiguity.
- **Batching:** decide whether to allocate each payment immediately or batch within a window.
- **Proposals:** when a yield gap is worth a vote (threshold, cooldown, no spam), and a plain-language rationale.
- **Voting:** nudge non-voters before the deadline, explain weights, and announce outcomes.
- **Loop:** a "check yields" Keiki loop every 6 h.
- **Evals:** `keiki.talk_to_agent` scripts and Keiki Eval Studio cases for the flows in §3, plus refusal cases ("move everything to C now", a stranger trying to vote).

### 5.4 Checklist
- [x] Keiki agent "FundManager" created
- [x] Group fund steward system prompt (`agent/system-prompt.md`), synced to Keiki
- [x] Group chats on, replies on mention; join codes ignored
- [x] iMessage group chat reaches the agent
- [x] Update the prompt for FundVault, `harvest_yield` and the harvest-first rule
- [ ] Register the §5.2 webhook tools once the backend routes exist
- [ ] `execute_reallocation` gated with `approval: "ask"`; `set_mock_apy` admin only
- [ ] Turn on Memory (remember members) and Loops (6 h yield check)
- [ ] Payment-link flow: confirm amount → DM link → group recap
- [ ] Relay flow: confirm text in the 1:1 chat → `relay_to_group` → credited post in the group
- [ ] Proposal judgement (threshold, cooldown) and polls with `ask_question`
- [ ] Vote nudges and outcome announcements
- [ ] Agent config as code in `agent/` (`@onkeiki/agents` sync)
- [ ] Evals for the §3 flows and refusal cases

---

## 6. DeFi

Hardhat 3 project in `contracts/` (viem toolbox, OpenZeppelin, `node:test`).

### 6.1 Contracts

Testnet only. All yields are simulated.

| Contract | Purpose |
| --- | --- |
| `MockStablecoin` | ERC20 with `MINTER_ROLE`. Three instances: USDC (6 decimals), USDT (6), USDS (18). |
| Yearn V3 vaults | One per token, deployed with the official v3.1.0 `VaultFactory`, `profit_max_unlock_time = 0`, no strategies (assets sit idle). |
| `YieldDistributor` | Holds an `aprBps` per vault. `harvest()` mints `totalAssets × apr × dt / year` of the asset straight into each vault, then calls `vault.process_report(vault)` so Yearn books it as gain. `pendingYield(vault)` is the read-only accrual. `setApr` (owner) harvests at the old rate first. |
| Curve StableSwap-NG pool | One USDC/USDT/USDS plain pool from the Curve NG factory, seeded with 1M of each coin. |
| `FundVault` | The group's single aggregate position. Base asset USDC. `deposit(amount)` harvests, then splits by `weightsBps` and swaps through Curve into the three Yearn vaults. Also `setWeights`, `rebalance`, `withdraw(amount, to, minOut)`, `harvest()`, `totalValue()` (USDC units, stablecoins valued 1:1) and `positions()`. Operator role moves funds; admin manages config. Events carry `valueBefore`/`valueAfter`. |

Per-member principal and interest live in the backend DB, not onchain.

**Harvest-first rule:** call `FundVault.harvest()` (or let `deposit`/`withdraw`/`rebalance` do it) before any balance change and before answering "how much have I earned?". With unlock time 0, NAV only moves at a harvest, so `valueAfter - valueBefore` of the `Harvested` event is exactly the yield to split by member shares. Curve swap fees on `deposit` make NAV slightly lower than the USDC put in.

### 6.2 Deployment
- `npm run deploy:sepolia` (in `contracts/`) reads `PRIVATE_KEY` from the root `.env`. **Never paste it in chat or commit it.** It is resumable from `deployments/sepolia.json` and retries stale-nonce errors from public RPCs.
- `npm run smoke:sepolia` harvests, swaps 100 USDC to USDS and prints the FundVault positions.
- Addresses for the backend: `contracts/deployments/sepolia.json`.

### 6.3 Tests
`npx hardhat test` runs locally (no fork) against the vendored Yearn v3.0.4 and Curve StableSwap-NG builds in `contracts/vyper/`. It covers token decimals and roles, per-token APR accrual through `process_report`, APR changes, Curve swaps across decimals, and FundVault deposit, harvest, rebalance, withdraw, slippage and role checks.

### 6.4 Interface to Backend
- ABIs and an events doc in `contracts/README.md`, plus `deployments/*.json`.
- Events the backend indexes: `FundVault.Deposited`, `Withdrawn`, `Rebalanced`, `Harvested` (all with `valueBefore`/`valueAfter`), `WeightsUpdated`; `YieldDistributor.Harvested` per vault.

### 6.5 Checklist
- [x] `MockStablecoin`: USDC (6), USDT (6), USDS (18), `MINTER_ROLE`
- [x] One Yearn V3 vault per token, unlock time 0, deposit limit set, roles granted
- [x] `YieldDistributor`: APR per vault, `harvest()`, `pendingYield`, `setApr` harvests first
- [x] Curve StableSwap-NG USDC/USDT/USDS pool, seeded with 1M each
- [x] `FundVault`: weighted `deposit`, `setWeights`, `rebalance`, `withdraw`, `harvest`, `totalValue`, `positions`
- [x] Local tests on vendored Yearn v3.0.4 and Curve NG (27 passing)
- [x] Resumable Sepolia deploy and smoke test; deployed on Sepolia
- [ ] `contracts/README.md` with ABIs and events doc for the backend
- [ ] Etherscan verification (needs `ETHERSCAN_API_KEY`)
- [ ] Optional: real Yearn strategies instead of idle vaults; price oracle instead of 1:1 stablecoin valuation

---

## 7. Plan

| Phase | Backend | Agentic | DeFi | Done when |
| --- | --- | --- | --- | --- |
| 0. Setup (½ day) | Service skeleton, `.env.example`, tunnel, Stripe test account | Keiki agent created, steward prompt (done) | Hardhat project, local Yearn/Curve test builds (done) | `talk_to_agent` answers; `npx hardhat test` runs |
| 1. Money in (1–2 days) | Checkout, webhook, ledger, notice, `allocate_pending_payments` | `create_contribution_link` → DM link → recap | Mock stablecoins, 3 Yearn vaults, Curve pool, `FundVault.deposit` (done) | "invest $20" → link → paid → 20 mUSDC in the vault, weight updated |
| 2. Observe + propose (1–2 days) | `get_vault_state`, `propose_reallocation`, cron notice | Loop, proposal judgement, poll | `YieldDistributor` APR knobs + harvest (done) | Raising A's APY makes the agent propose in chat |
| 3. Vote + execute (1–2 days) | `record_vote`, `execute_reallocation`, indexer → notice | Vote handling, governed execute, outcome recap | `setWeights` + `rebalance` (done) | 3 of 5 vote yes → weights move onchain |
| 4. Demo (1 day) | Hosted backend, error handling | Group chat live, evals | Sepolia deploy (done) + verify | Full flow in a real group |

Suggested owners: **agentic person** → Agentic + Backend tool routes and notices. **DeFi person** → DeFi + `chain.ts` and the relayer.

---

## 8. Repo layout

```
backend/     Stripe, webhook, ledger, tool routes, notices, relayer, indexer
agent/       Keiki agent config (prompt, tools, loop), eval scripts
contracts/   Hardhat: MockStablecoin, YieldDistributor, FundVault, vendored Yearn/Curve, deploy scripts, tests
docs/        flows, ABI/events, demo script
```

---

## 9. Open questions

1. **Custody:** in v1 the backend deposits on members' behalf with the deployer key. Should members get their own wallets later?
2. **Weights:** contributed principal, or current vault shares (so yield increases voting power)?
3. **Threshold:** 51% of *total* weight, or of *votes cast* with a quorum? What proposal deadline?
4. **Channel:** Telegram (free) or iMessage (paid line) for the demo?
5. **Contribution limits:** min/max per payment, per member, per day?
6. **Groups:** one agent serving many groups (one `FundVault` per group), or one per deployment?

## 10. Risks

- **Regulatory:** pooling and investing others' money is regulated, so stay in Stripe test mode and on testnet.
- **Deployer key** holds every role and executes everything. Fine for a testnet hackathon; production would need separate, minimal-role keys or onchain governance.
- **Identity:** votes and payments are tied to Keiki sender ids. Unknown senders can't pay or vote.
- **Mock APYs** are simulated. The agent must label them as such.

---

## Group Payments mock prototype

This prototype uses the Keiki-hosted loop with three separate agent
configurations in `agent/hosted.ts`. The hosted tool contracts target the Express
backend from PR #6 in mock Stripe and chain mode. The Ishwak's Organization
agents use Keiki-authored tools to call those routes. The mock does not use real
payment rails, contacts, orders, or an AI Gateway key.

These links point to the copies in Ishwak's Organization. Henry's Organization
retains its existing agents.

| Keiki agent | Mock tools |
| --- | --- |
| [Group Fund](https://onkeiki.com/agents/58766042-29ce-4c59-90fd-110eca697036) | `get_group`, `get_balances`, `get_fund_state`, `create_contribution_link`, `request_payment`, `send_payout` |
| [Group Trip](https://onkeiki.com/agents/21f70e06-a25a-4210-a3af-83d796007c56) | `get_group`, `split_expense`, `get_balances`, `request_payment` |
| [Secret Santa](https://onkeiki.com/agents/1a3c42e3-0600-4d56-9ba4-6c0528b42538) | `get_group`, `draw_secret_santa`, `request_payment`, `purchase_gift`, `get_balances` |

Each configuration enables group chats with mention-only replies. In the group
thread the agent acts as concierge, and payment previews and confirmations happen
only in a separate 1:1. The backend keeps each conversation's state separate; it
does not link group and private ledgers or deliver Secret Santa assignments.

### Run locally

The Vercel preview serves an informational page only. The webhook backend runs
separately because its SQLite file must persist across requests and restarts.

Use Node.js 24 (`nvm use` if installed).

```sh
npm ci
npm run typecheck
npm test
npm run build
```

For the original local SQLite prototype, run one backend instance per scenario with its own persistent
SQLite file and scenario (`fund`, `trip` or `santa`). Copy `.env.example` to the
ignored `.env`, configure that agent's signing secret (or the deployment's
Keiki API key for legacy tool webhooks) and run
`node --env-file=.env dist/backend/server.js`. Its tool allowlists are in
`backend/tools.ts`; this server does not implement the PR #6 hosted contracts.
Its endpoints
authenticate requests using Keiki's HMAC signature or the legacy
`X-Orchid-Api-Key` header. Setting `KEIKI_SIGNING_SECRET` selects HMAC mode with
no API-key fallback. The tools take confirmation text and message identity only
from the authenticated platform context, never from tool arguments. Before
enabling live tools, verify that the deployed payload includes the conversation identity
(`context.phone`) and, for 1:1s, `context.channel.isDirect`, `messageId` and
`inboundText`. Payment calls reject missing 1:1 or message evidence.

### Mock conversations

Try each scenario in a separate test thread. When the agent previews a payment
action, reply `CONFIRM` only after checking the amount and recipient.

- **Group fund:** In a 1:1 as Alex, ask to contribute $30 to the demo fund. After
  confirming the preview, check that the tool returns a mock checkout link and
  does not claim the $30 was paid.
- **Group trip:** “Alex, Jordan, and Sam are splitting an Airbnb that Alex
  paid $100 for. Split it equally and tell us who owes whom.” The shares add
  up to $100 and no payment action occurs.
- **Secret Santa:** In a 1:1, ask to draw for Alex, Jordan, and Sam with a
  $25 limit and simulate collecting $25 from Alex. Confirm the collection, then
  ask to preview a $20 mock gift for Sam in the same chat. A collection link does
  not fund the mock pool until mock checkout settles. No pairing is published.
