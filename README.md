# Group Fund Agent — Proposal

An agent that runs a shared investment fund for a group chat. Members pay in by card (Stripe). The agent turns each payment 1:1 into onchain funds, deposits them into a Yearn V3 allocator vault with several weighted strategies, watches yields, and proposes reallocations. Members vote in the chat, with votes weighted by contribution, and the change runs onchain only after the vote passes the threshold.

**Keiki** ([onkeiki.com](https://onkeiki.com)) is the interface layer: group chat, polls, approvals, memory and the agent loop.
**Stripe** handles payments (test mode).
**Yearn V3** vaults on **Sepolia**, or a local Anvil node, handle allocation, using mock tokens and mock strategies.

> Status: proposal. Nothing is built yet. A Keiki org ("Ishwak's Organization", Starter trial) is connected and has no agents yet.

---

## 1. What we checked (and what it means for the design)

| Question | Answer (from docs, Dec 2026) | Design consequence |
| --- | --- | --- |
| Does Keiki support Stripe? | Partly. Keiki **Payments** ([docs/payments](https://onkeiki.com/docs/payments.md)) runs on Grosso, which sits on Stripe Connect. The org onboards a business, and the agent then sends `payments_request` links. On iMessage it can also send an Apple Pay "Vault Pay" card. Grosso → Keiki settlement webhooks notify the **agent**. There is no generic "forward my Stripe webhooks" feature. | Two options, see §4. **Recommended:** our own Stripe account in test mode, with the Stripe webhook going to **our backend**, which then wakes the agent. |
| Can an outside event (e.g. a Stripe webhook) trigger the agent? | Yes. `POST /api/v1/developer/agents/:agentId/notice` with `{ text, phone }` starts a turn in an existing conversation. The text is for the agent and is never shown verbatim ([agent-api#notices](https://onkeiki.com/docs/agent-api.md)). | Stripe webhook → backend → **notice** → the agent decides what to do. This keeps the system agentic rather than a hardcoded workflow. |
| Group chats + voting? | `features.groupChats` works on Telegram and iMessage (iMessage needs an Instant/Standard dedicated line). `ask_question` sends a **native poll** on iMessage (numbered text elsewhere), and group votes keep each member's identity ([channels](https://onkeiki.com/docs/channels.md), [cloud-agents#group-chats](https://onkeiki.com/docs/cloud-agents.md)). Group conversation id: `imsg:chat:<id>` / `tg:chat:<id>`. | Voting happens in the group, the agent records each vote with a tool, and the **contract** tallies the weights. |
| Custom tools? | Webhook tools (`executionType: "webhook"`, `webhookUrl`) or SDK `defineTool` (`@onkeiki/agents`). Tools can have `policy: { approval: "ask", approvalProof: "verified" }`, so a person approves the exact stored call ([actions](https://onkeiki.com/docs/actions.md)). | Our backend exposes fund/vault tools. Moving money onchain is a **governed action**. |
| Scheduled observation? | Agents have **scheduled loops** (`agents.get_loops`, run history, pause/resume), plus SDK alerts with cron schedules. | A loop runs every N hours: read APYs, and if the difference is meaningful, propose a reallocation. A backend cron + notice is the fallback. |
| Per-chat state? | Authored tools get `ctx.storage` (a JSON row store keyed per conversation) and `ctx.channel.userId` (sender). | We keep the **source of truth** in our backend and onchain. Keiki memory is only conversational. |
| Yearn V3 on Sepolia? | Checked with `eth_getCode`. **v3.1.0** `VaultFactory` `0x310aC28ACF5E514abDbFF9Ab25e21f1bfe22bcAC` and `TokenizedStrategy` `0x310f5Db015E9d6E542fd41bd4542640790791e76` are deployed on Sepolia. v3.1.1 is **not**. The address provider `0x775F09d6…653c`, Role Manager Factory `0xca12459a…e5Ce` and APR Oracle `0x1981AD9F…aF92` are also present. | Use the v3.1.0 factory on Sepolia. Locally, run `anvil --fork-url $SEPOLIA_RPC` to reuse the same contracts. |

---

## 2. Architecture

```
 ┌───────────── Group chat (Telegram / iMessage) ─────────────┐
 │  members talk, pay, vote   ◄──── agent posts, polls, recaps │
 └──────────────────────────────┬──────────────────────────────┘
                                │ Keiki (channels, memory, polls, approvals, loops)
                     ┌──────────▼───────────┐
                     │  Fund Agent (Keiki)  │  system prompt + tools + loop
                     └──────────┬───────────┘
              webhook tools     │      ▲  notice (Stripe paid, vote closed, APY moved)
                     ┌──────────▼──────┴────┐       Stripe webhooks
                     │  Fund Backend (TS)   │◄──────────────────── Stripe (test mode)
                     │  ledger, tools API,  │──── Checkout / Customer Portal links
                     │  relayer/signer      │
                     └──────────┬───────────┘
                                │ viem
          ┌─────────────────────▼──────────────────────────────┐
          │ Sepolia / Anvil                                    │
          │  MockUSDC ──► GroupFund (members, weights, votes)  │
          │                  │ deposit / update_debt           │
          │                  ▼                                 │
          │        Yearn V3 Allocator Vault (v3.1.0 factory)   │
          │          ├─ MockStrategy A (APY knob)              │
          │          ├─ MockStrategy B (APY knob)              │
          │          └─ MockStrategy C (APY knob)              │
          └────────────────────────────────────────────────────┘
```

**Why it's agentic, not a workflow:** the backend and contracts only *enforce* rules: the allowlist, 1:1 minting, the vote threshold and the maximum shift per proposal. The agent *decides*. It decides when a payment batch should be allocated, whether an APY change is worth a proposal, how to explain trade-offs, when to nudge non-voters, and how to answer free-form questions ("how much is my share worth?", "why did we move out of B?"). Events reach it as notices or scheduled loop runs, and it picks its own tools.

---

## 3. Core flows

### 3.1 Join + contribute
1. A member says "I'm in for $100" in the group.
2. The agent calls `create_contribution_link({ amount_cents })`. The backend creates a Stripe Checkout Session with `client_reference_id = <keiki conversation>:<sender id>`. The agent sends the link privately with `send_direct_message`.
3. Stripe fires `checkout.session.completed` → backend verifies the signature, then writes a `pending_payment` row (idempotent on the event id).
4. Backend → `POST /agents/:id/notice` with `{ phone: "<group conversation id>", text: "Payment pi_… $100 from member X settled" }`.
5. The agent decides whether to allocate now or batch, then calls `allocate_pending_payments()`. The backend mints `MockUSDC` 1:1 (100 USD → 100e6 mUSDC) and calls `GroupFund.depositFor(member, amount)`. GroupFund deposits into the vault and credits the member's weight.
6. The agent posts a recap: pool size, the member's share, and the current allocation.

**Card changes:** `update_payment_method()` returns a Stripe Customer Portal link (a SetupIntent under the hood).

### 3.2 Observe + propose
1. A Keiki loop (e.g. every 6 h) or a backend cron notice wakes the agent.
2. The agent calls `get_vault_state()`, which returns each strategy's APY (from `MockStrategy.apr()` / the Yearn APR Oracle), its current debt, and target weights.
3. If the agent judges the gain meaningful, it calls `propose_reallocation({ targets: [{strategy, bps}], rationale })`. GroupFund creates a proposal with a deadline, and the backend returns its id.
4. The agent posts a poll with `ask_question`: "Move 30% from B (3.1%) to A (7.8%)? Yes / No".

### 3.3 Vote + execute
1. Each poll vote arrives as an inbound message carrying the member's identity. The agent calls `record_vote({ proposal_id, member, support })`. The backend relayer submits `GroupFund.castVoteFor(...)`. The relayer acts as the member's custodial signer; in v1 it maps Keiki sender id → member address.
2. GroupFund tallies by weight. Once `yes ≥ 51%` of the total weight, or after the deadline, the backend sends a notice.
3. The agent calls `execute_reallocation({ proposal_id })`. This is a **governed action** (`approval: "ask"`), so the contract call only runs after an approver confirms. The contract checks quorum and calls `vault.update_debt(strategy, newDebt)` for each strategy (GroupFund holds the vault's `DEBT_MANAGER_ROLE`).
4. The agent posts the result with tx links.

### 3.4 Withdraw (stretch)
`request_withdrawal` → vault `redeem` of the member's shares → mUSDC burn → Stripe refund/payout (test mode only).

---

## 4. Payments: options

| | **A. Own Stripe (recommended)** | **B. Keiki Payments (Grosso/Stripe Connect)** |
| --- | --- | --- |
| Who gets the webhook | Our backend (`checkout.session.completed`) | Keiki (Grosso → Keiki), which notifies the agent only |
| Setup | Stripe test keys, a webhook endpoint | Org signup + identity verification on Grosso, then `features.payments` |
| Ledger control | Full: we map payment → member → onchain mint | Indirect: poll `payments_request_status` to sync |
| Card updates | Customer Portal | Not documented |
| Apple Pay in iMessage | Via Checkout | Native Vault Pay card |
| Effort | 1 day | Faster to demo, harder to integrate with onchain minting |

Pooling real money for investment is regulated, so **test mode only** for this project.

---

## 5. Smart contracts (DeFi owner)

Foundry project in `contracts/`.

| Contract | Purpose |
| --- | --- |
| `MockUSDC` | ERC20, 6 decimals, `mint` restricted to the backend minter. Represents fiat 1:1. |
| `MockStrategy` | Yearn **TokenizedStrategy** (from `yearn/tokenized-strategy-foundry-mix`, `BaseStrategy`). It has a settable `aprBps`. `_harvestAndReport()` mints simulated profit (`assets * apr * dt / year`) so `report()` shows real yield. There are 3 instances (A, B, C). |
| Allocator vault | Deployed with the Yearn v3.1.0 `VaultFactory.deploy_new_vault(asset, name, symbol, role_manager, profit_max_unlock_time)`. Strategies are added with `add_strategy` and `update_max_debt_for_strategy`. |
| `GroupFund` | One per group. It holds member weights (contributed principal, or vault shares per member), the strategy **allowlist**, proposals (`targets[]`, deadline, `maxShiftBps`), weighted votes (`castVoteFor` callable by the relayer), `thresholdBps = 5100`, and `execute()`, which calls `update_debt`. It emits events the backend indexes. |
| (optional) Yearn `DebtAllocator` | Can replace the custom `execute()` if we want Yearn's target-ratio logic. |

**Deploy targets:**
- `anvil --fork-url $SEPOLIA_RPC_URL` for daily development. It is free, instant and reuses the Yearn v3.1.0 factory.
- Sepolia for the demo. `DEPLOYER_PRIVATE_KEY` goes in a gitignored `.env` (and a GitHub Actions secret if CI deploys). **Never paste it in chat or commit it.**

**Tests:** 1:1 mint accounting, weight math, a 51% threshold edge case, max-shift guard, non-allowlisted strategy rejection, and APY simulation across `report()`.

---

## 6. Agent + backend (agentic-systems owner)

**Harness:** start with a **Keiki-hosted agent** whose tools are **webhook tools** pointing at our backend. It's the least infrastructure, and Keiki runs the loop, memory and polls. If we later want our own model loop, switch to the **external harness** (AI SDK / Eve, via `npx @onkeiki/cli init`) without changing the tools.

**Backend** (`backend/`, TypeScript, Hono or Express, viem, Postgres or SQLite):
- `POST /stripe/webhook`: verify the signature, store the payment, send a notice.
- `POST /tools/*`: one route per tool. Verify Keiki's signature and resolve the sender → member.
- Indexer: GroupFund events → DB.
- Relayer: signs txs with a hot key on Sepolia.

**Tools:**

| Tool | Gate |
| --- | --- |
| `get_fund_state` (pool, members, weights, my share) | allow |
| `get_vault_state` (strategies, APY, debt, targets) | allow |
| `create_contribution_link`, `update_payment_method` | allow |
| `list_pending_payments` | allow |
| `allocate_pending_payments` | allow (1:1 rule enforced by backend) |
| `propose_reallocation` | allow (contract enforces allowlist + max shift) |
| `record_vote` | allow (only from the voter's own sender id) |
| `execute_reallocation` | `approval: "ask"`, `approvalProof: "verified"` |
| `set_mock_apy` (demo only) | admin-only scope |

**Agent config:** `features.groupChats: true`, Group replies = Mention. The system prompt covers its role, a no-financial-advice disclaimer, and the rules it can never break: never invent balances, always quote tool output, never execute without a passed vote. It has a loop "check yields every 6 h" and a stable `external_ref: group-fund`.

**Channel:** Telegram for development (free, group support, needs a @BotFather token stored as a Keiki secret). iMessage for the demo needs a dedicated Instant/Standard line, which is **paid**.

---

## 7. Plan and split

| Phase | DeFi owner | Agentic owner | Done when |
| --- | --- | --- | --- |
| 0. Setup (½ day) | Foundry repo, Anvil fork, `.env.example` | Keiki agent created (sandbox), backend skeleton, Stripe test account | `talk_to_agent` answers; `forge test` runs |
| 1. Money in (1–2 days) | `MockUSDC`, `GroupFund.depositFor`, vault + 3 `MockStrategy` on the fork | Checkout links, Stripe webhook → notice → `allocate_pending_payments` | 5 test cards × $100 → 500 mUSDC in the vault, weights 20% each |
| 2. Observe + propose (1–2 days) | APY knobs, `report()` profit, `get_vault_state` view, proposals | Loop + `get_vault_state`/`propose_reallocation`, poll in group | Changing A's APY makes the agent propose a move in chat |
| 3. Vote + execute (1–2 days) | Weighted voting, threshold, `execute()` → `update_debt` | `record_vote`, governed `execute_reallocation`, recap with tx links | 3 of 5 vote yes → debt moves onchain |
| 4. Demo hardening (1 day) | Sepolia deploy + verify, scripts | Telegram group live, eval transcripts, failure handling | Full demo in a real group |

**Interface contract between the two owners:** an ABI and events doc in `contracts/README.md`, plus a typed `backend/src/chain.ts` wrapper. Agree on it at the end of phase 0.

---

## 8. Repo layout

```
contracts/   Foundry: MockUSDC, MockStrategy, GroupFund, deploy scripts, tests
backend/     TS service: Stripe webhook, tool routes, relayer, indexer
agent/       Keiki agent config (prompt, tools, loop) synced via @onkeiki/agents or deploy_agent
docs/        flows, ABI, demo script
```

---

## 9. Open questions

1. **Custody:** v1 uses a backend relayer to vote for members. Should members get their own wallets (e.g. smart accounts) later?
2. **Weights:** use contributed principal, or current vault shares (so yield increases voting power)?
3. **Threshold:** 51% of *total* weight or of *votes cast* (with quorum)? Proposal deadline?
4. **Channel:** Telegram (free) or iMessage (paid dedicated line) for the demo?
5. **Payments:** confirm option A (own Stripe test mode).
6. Is one group per deployment enough, or should one agent serve many groups (one `GroupFund` per `tg:chat:` id)?

## 10. Risks

- **Regulatory:** pooling and investing others' money is regulated, so keep everything in test mode and on testnet.
- **Relayer key** is a single point of trust. Keep it scoped, separate from the deployer key, and the contracts enforce all rules regardless.
- **Poll identity:** votes are tied to Keiki sender ids. Unknown senders can't vote.
- **Mock APYs** are simulated. Label them clearly in chat.
