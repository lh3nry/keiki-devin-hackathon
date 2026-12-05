# Group Fund Agent — Proposal

An agent that runs a shared investment fund for a group chat. Members ask to invest ("I want to put in $20"), the agent sends them a Stripe payment link, and every settled payment becomes funds onchain 1:1. Those funds go into a Yearn V3 allocator vault with several weighted strategies. The agent watches yields and proposes reallocations, members vote in the chat with votes weighted by contribution, and the change runs onchain only after the vote passes the threshold.

**Keiki** ([onkeiki.com](https://onkeiki.com)) is the interface layer: group chat, polls, approvals, memory and the agent loop.
**Stripe** (test mode) handles payments.
**Yearn V3** on **Sepolia**, or a local Hardhat fork of it, handles allocation, using mock tokens and mock strategies.

The work splits into three areas:

| Area | Owns | Section |
| --- | --- | --- |
| **Backend** | Stripe, webhooks, ledger, tool HTTP API, chain relayer, Keiki notices | [§4](#4-backend) |
| **Agentic** | Keiki agent: prompt, tools, group chat, polls, loops, approvals, evals | [§5](#5-agentic) |
| **DeFi** | Mock token, mock strategies, Yearn vault, GroupFund (weights, votes, execution) | [§6](#6-defi) |

> Status: proposal. A Keiki org ("Ishwak's Organization", Starter trial) is connected; no agent is created yet.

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
          │  MockUSDC ──► GroupFund (members, weights, votes)  │
          │                 │ deposit / update_debt            │
          │                 ▼                                  │
          │      Yearn V3 Allocator Vault (v3.1.0 factory)     │
          │        ├─ MockStrategy A (APY knob)                │
          │        ├─ MockStrategy B (APY knob)                │
          │        └─ MockStrategy C (APY knob)                │
          └────────────────────────────────────────────────────┘
```

**Agentic, not a workflow:** the backend and contracts only *enforce* rules: the 1:1 mint, the strategy allowlist, the vote threshold and the maximum shift per proposal. The agent *decides*. It chooses when to allocate, whether a yield change is worth a proposal, how to explain it, when to nudge voters, and how to answer free-form questions. Events reach it as notices or loop runs, and it picks its own tools.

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
| 9 | The backend relayer mints 20 mUSDC (6 decimals) and calls `GroupFund.depositFor(member, 20e6)`. | Backend → DeFi |
| 10 | `GroupFund` deposits into the vault, credits the member's weight, and emits `Deposited`. The vault spreads debt across strategies by target weights. | DeFi |
| 11 | The backend indexer records the tx. The tool returns `{ tx_hash, new_weight_bps, pool_total }`. | Backend |
| 12 | The agent posts a recap in the group: the pool size, the member's share, and the allocation, with an explorer link. | Agentic |

Edge cases: an expired or abandoned Checkout gets a nudge from the agent after N hours. A refund or dispute sends a notice, and the agent explains it. Card changes go through `update_payment_method`, which returns a Stripe Customer Portal link.

### 3.2 Observe → propose → vote → execute

| # | Step | Area |
| --- | --- | --- |
| 1 | A Keiki loop (every 6 h) or a backend cron notice wakes the agent. | Agentic / Backend |
| 2 | The agent calls `get_vault_state()`. The backend reads `MockStrategy.aprBps()` / the APR oracle, the debts and the targets. | Agentic → Backend → DeFi |
| 3 | If the agent judges the gain worthwhile, it calls `propose_reallocation({ targets, rationale })`. The backend calls `GroupFund.propose(...)`. | Agentic → Backend → DeFi |
| 4 | The agent posts a poll with `ask_question`: "Move 30% from B (3.1%) to A (7.8%)? Yes / No". | Agentic |
| 5 | Each vote arrives with the voter's identity. The agent calls `record_vote`, and the backend relayer calls `GroupFund.castVoteFor(member, id, support)`. | Agentic → Backend → DeFi |
| 6 | The contract tallies by weight. When `yes ≥ 51%`, or the deadline passes, the indexer sees it and sends a notice. | DeFi → Backend |
| 7 | The agent calls `execute_reallocation` (a governed action, `approval: "ask"`). After approval, `GroupFund.execute(id)` calls `vault.update_debt` for each strategy. | Agentic → Backend → DeFi |
| 8 | The agent posts the result with tx links. | Agentic |

---

## 4. Backend

TypeScript service in `backend/` (Hono or Express, viem, SQLite or Postgres). It is the only component that holds secrets or signs transactions.

### 4.1 Stripe
- `createContributionCheckout(member, amount_cents)`: creates a Checkout Session with the metadata described in 3.1, sets success/cancel URLs, and expires the session after 24 h.
- `POST /stripe/webhook`: verifies the signature with `STRIPE_WEBHOOK_SECRET` and handles `checkout.session.completed`, `checkout.session.expired`, `charge.refunded` and `charge.dispute.created`. Processing is idempotent on the event id.
- Stripe Customer per member, plus a Customer Portal link for card changes.
- Test mode only.

### 4.2 Ledger (DB)
- `members` (keiki_sender_id, conversation_id, stripe_customer_id, chain_address)
- `payment_requests` (request_id, member, amount, checkout_id, status)
- `payments` (stripe_event_id, amount, status: settled|allocated|refunded)
- `allocations` (payment ids, tx_hash, mint amount)
- `proposals` / `votes` (mirrors of onchain state from the indexer)

### 4.3 Tool API for Keiki
- One `POST /tools/<name>` route per tool in §5.2. Each verifies the Keiki request signature and resolves `ctx.channel.userId` → member.
- Enforces business rules the agent can't override: the 1:1 mint (minted amount == settled cents × 10⁴ at 6 decimals), and a vote may only be cast by the sender who owns it.
- Registered with Keiki as webhook tools (`executionType: "webhook"`).

### 4.4 Keiki notices
- `notifyAgent(conversationId, text)` → `POST /api/v1/developer/agents/:id/notice`. It is sent when a payment settles or expires, a vote passes or expires, an execution is confirmed, or (from cron) an APY moves.
- Needs `KEIKI_API_KEY` with `agents:write`.

### 4.5 Chain relayer and indexer
- Relayer: a viem wallet using `RELAYER_PRIVATE_KEY`, separate from the deployer key. It holds the `MockUSDC` minter role and GroupFund's relayer role.
- Indexer: subscribes to GroupFund and vault events and updates the DB.
- `chain.ts`: a typed wrapper generated from the DeFi ABIs. This is the interface contract with DeFi.

### 4.6 Infra
- Public HTTPS URL for Stripe and Keiki: `npx @onkeiki/cli dev --port <port>` (a tunnel) for development, any host for the demo.
- `.env` (gitignored) holds `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `KEIKI_API_KEY`, `KEIKI_AGENT_ID`, `RPC_URL`, `RELAYER_PRIVATE_KEY` and contract addresses. A committed `.env.example` lists the names.

---

## 5. Agentic

The Keiki agent lives in `agent/`. Its config is synced with `@onkeiki/agents` (`kit.sync()`) or `keiki.deploy_agent` with `external_ref: "group-fund"`.

### 5.1 Agent config
- **Harness:** Keiki-hosted, with backend webhook tools. Keiki runs the loop, memory and polls. If we later want our own model loop, we can switch to the external harness (AI SDK / Eve via `npx @onkeiki/cli init`) and keep the same tools.
- **Group chats:** `features.groupChats: true`, with Group replies set to *Mention*.
- **Channel:** Telegram for development (free; the @BotFather token is stored as a Keiki secret). iMessage for the demo needs a paid dedicated Instant/Standard line.
- **System prompt:** the fund steward role, plus the rules it can never break. It never invents balances and always quotes tool output. It sends payment links only by DM. It never executes without a passed vote. It doesn't give financial advice, and it labels mock APYs as simulated.

### 5.2 Tools (implemented by Backend, used by Agentic)

| Tool | Purpose | Gate |
| --- | --- | --- |
| `create_contribution_link` | Stripe Checkout URL for an amount | allow |
| `update_payment_method` | Customer Portal URL | allow |
| `list_pending_payments` | Settled but not yet allocated | allow |
| `allocate_pending_payments` | Mint 1:1 + `depositFor` | allow (backend enforces 1:1) |
| `get_fund_state` | Pool, members, weights, "my share" | allow |
| `get_vault_state` | Strategies, APY, debt, targets | allow |
| `propose_reallocation` | Create onchain proposal | allow (contract enforces allowlist and max shift) |
| `record_vote` | Cast the sender's weighted vote | allow (sender only) |
| `execute_reallocation` | `GroupFund.execute` | `approval: "ask"`, `approvalProof: "verified"` |
| `set_mock_apy` | Demo knob | admin scope only |

Keiki built-ins used: `send_direct_message`, `ask_question`.

### 5.3 Behaviours to design and evaluate
- **Intent handling:** parse "invest 20" / "put in another fifty", confirm the amount, and handle ambiguity.
- **Batching:** decide whether to allocate each payment immediately or batch within a window.
- **Proposals:** when a yield gap is worth a vote (threshold, cooldown, no spam), and a plain-language rationale.
- **Voting:** nudge non-voters before the deadline, explain weights, and announce outcomes.
- **Loop:** a "check yields" Keiki loop every 6 h.
- **Evals:** `keiki.talk_to_agent` scripts and Keiki Eval Studio cases for the flows in §3, plus refusal cases ("move everything to C now", a stranger trying to vote).

---

## 6. DeFi

Hardhat 3 project in `contracts/` (viem toolbox, OpenZeppelin, `node:test`).

### 6.1 Contracts

| Contract | Purpose |
| --- | --- |
| `MockUSDC` | ERC20, 6 decimals. `mint` is restricted to the relayer/minter. It represents fiat 1:1. |
| `MockStrategy` | Yearn **TokenizedStrategy** (`BaseStrategy`). Owner sets `aprBps`. `_harvestAndReport()` mints simulated profit (`assets × apr × dt / year`), so `report()` shows real yield. Three instances: A, B, C. |
| Allocator vault | Deployed with the Yearn v3.1.0 `VaultFactory.deploy_new_vault(asset, name, symbol, role_manager, profit_max_unlock_time)`. Then `add_strategy` and `update_max_debt_for_strategy` for each strategy. |
| `GroupFund` | One per group. `depositFor(member, amount)` credits the member's weight and deposits into the vault. It also holds the strategy allowlist, `propose(targets[], deadline)` with a `maxShiftBps` guard, `castVoteFor(member, id, support)` (relayer only), `thresholdBps = 5100`, and `execute(id)`, which calls `vault.update_debt` per strategy. GroupFund holds the vault's debt-manager role. Events: `Deposited`, `Proposed`, `Voted`, `Executed`. |
| (optional) Yearn `DebtAllocator` | Can replace the custom `execute()` with Yearn's target-ratio logic. |

### 6.2 Deployment
- **Local:** `npx hardhat node --fork $SEPOLIA_RPC_URL` reuses the Yearn v3.1.0 factory, and the deploy script sets everything up in one go.
- **Sepolia:** for the demo, with contracts verified on Etherscan. `DEPLOYER_PRIVATE_KEY` goes in a gitignored `.env` (or a CI secret). **Never paste it in chat or commit it.**
- Output a `deployments/<chain>.json` of addresses for the backend.

### 6.3 Tests
- 1:1 accounting: 5 × $100 deposits → 500 mUSDC in the vault, weights of 20% each.
- Weight math with unequal deposits.
- The 51% threshold edge case (exactly 5100 bps), plus deadline expiry.
- The `maxShiftBps` guard and rejection of non-allowlisted strategies.
- APY simulation across `report()` and the effect on share price.

### 6.4 Interface to Backend
- ABIs and an events doc in `contracts/README.md`, plus `deployments/*.json`. Agree on them at the end of phase 0.

---

## 7. Plan

| Phase | Backend | Agentic | DeFi | Done when |
| --- | --- | --- | --- | --- |
| 0. Setup (½ day) | Service skeleton, `.env.example`, tunnel, Stripe test account | Keiki agent created in sandbox, prompt v0 | Hardhat project, Sepolia fork, interface doc | `talk_to_agent` answers; `npx hardhat test` runs |
| 1. Money in (1–2 days) | Checkout, webhook, ledger, notice, `allocate_pending_payments` | `create_contribution_link` → DM link → recap | `MockUSDC`, `GroupFund.depositFor`, vault + 3 strategies | "invest $20" → link → paid → 20 mUSDC in the vault, weight updated |
| 2. Observe + propose (1–2 days) | `get_vault_state`, `propose_reallocation`, cron notice | Loop, proposal judgement, poll | APY knobs, `report()` profit, `propose` | Raising A's APY makes the agent propose in chat |
| 3. Vote + execute (1–2 days) | `record_vote`, `execute_reallocation`, indexer → notice | Vote handling, governed execute, outcome recap | Weighted votes, threshold, `execute` → `update_debt` | 3 of 5 vote yes → debt moves onchain |
| 4. Demo (1 day) | Hosted backend, error handling | Telegram group live, evals | Sepolia deploy + verify | Full flow in a real group |

Suggested owners: **agentic person** → Agentic + Backend tool routes and notices. **DeFi person** → DeFi + `chain.ts` and the relayer.

---

## 8. Repo layout

```
backend/     Stripe, webhook, ledger, tool routes, notices, relayer, indexer
agent/       Keiki agent config (prompt, tools, loop), eval scripts
contracts/   Hardhat: MockUSDC, MockStrategy, GroupFund, deploy scripts, tests
docs/        flows, ABI/events, demo script
```

---

## 9. Open questions

1. **Custody:** in v1 the backend relayer votes and deposits on members' behalf. Should members get their own wallets later?
2. **Weights:** contributed principal, or current vault shares (so yield increases voting power)?
3. **Threshold:** 51% of *total* weight, or of *votes cast* with a quorum? What proposal deadline?
4. **Channel:** Telegram (free) or iMessage (paid line) for the demo?
5. **Contribution limits:** min/max per payment, per member, per day?
6. **Groups:** one agent serving many groups (one `GroupFund` per `tg:chat:` id), or one per deployment?

## 10. Risks

- **Regulatory:** pooling and investing others' money is regulated, so stay in Stripe test mode and on testnet.
- **Relayer key** is a single point of trust. Keep it separate from the deployer key, with minimal roles, and the contracts enforce all rules regardless.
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
