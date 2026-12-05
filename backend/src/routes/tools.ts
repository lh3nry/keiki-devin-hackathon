import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Database, ProposalStatus } from "../db/index.js";
import {
  applyExplicitHarvest,
  centsToMicroUsdc,
  chargeRebalanceCost,
  creditDeposit,
  formatUsdFromCents,
  formatUsdFromMicroUsdc,
  memberSwapCostMicroUsdc,
  memberTotalMicroUsdc,
  memberWeightBps,
  reconcilePreOpHarvest,
  tallyProposalVotes,
  totalPoolMicroUsdc,
  validateTargetWeights,
} from "../services/accounting.js";
import { ChainTxError, type ChainClient } from "../services/chain.js";
import type { AppConfig } from "../services/config.js";
import type { KeikiService } from "../services/keiki.js";
import type { StripeService } from "../services/stripe.js";

export interface ToolsRouterDeps {
  config: AppConfig;
  db: Database;
  chain: ChainClient;
  stripe: StripeService;
  keiki: KeikiService;
}

const E164 = /^\+[1-9]\d{7,14}$/;

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface ToolContext {
  senderId: string;
  conversationId: string;
  displayName?: string;
  args: Record<string, unknown>;
}

/**
 * Extracts Keiki sender/conversation context and tool arguments from either:
 *  - Keiki webhook envelope (`{ input | args | arguments, context | ctx: { channel: { userId, conversationId } } }`)
 *  - Flat JSON payload (`{ sender_id, conversation_id, ...args }`) or headers (`x-keiki-sender-id`, `x-keiki-conversation-id`)
 */
function extractToolContext(req: Request, requireSender = true): ToolContext {
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const ctx = (body.ctx ?? body.context ?? {}) as Record<string, unknown>;
  const channel = (ctx.channel ?? {}) as Record<string, unknown>;

  const senderId = String(
    channel.userId ??
      channel.senderId ??
      ctx.userId ??
      ctx.senderId ??
      body.sender_id ??
      body.keiki_sender_id ??
      req.header("x-keiki-sender-id") ??
      "",
  ).trim();

  const conversationId = String(
    channel.conversationId ??
      channel.chatId ??
      channel.phone ??
      ctx.conversationId ??
      ctx.phone ??
      body.conversation_id ??
      req.header("x-keiki-conversation-id") ??
      "default",
  ).trim();

  const rawDisplayName =
    channel.userName ??
    channel.displayName ??
    ctx.displayName ??
    body.display_name ??
    req.header("x-keiki-display-name");
  const displayName = typeof rawDisplayName === "string" && rawDisplayName.trim()
    ? rawDisplayName.trim()
    : undefined;

  if (requireSender && !senderId) {
    throw new HttpError(400, "Missing sender identity (ctx.channel.userId or sender_id).");
  }

  const rawArgs =
    (body.input && typeof body.input === "object" ? body.input : undefined) ??
    (body.args && typeof body.args === "object" ? body.args : undefined) ??
    (body.arguments && typeof body.arguments === "object" ? body.arguments : undefined) ??
    body;

  return {
    senderId,
    conversationId: conversationId || "default",
    displayName,
    args: rawArgs as Record<string, unknown>,
  };
}

function asyncHandler(fn: (req: Request, res: Response) => Promise<void>, passThrough = false) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then(() => passThrough && next(), next);
  };
}

const createContributionSchema = z.object({
  amount_cents: z.number().int().min(100, "Minimum contribution is 100 cents ($1.00)."),
});

const proposeReallocationSchema = z.object({
  targets: z.record(z.string(), z.number().int().min(0).max(10_000)),
  rationale: z.string().trim().min(3, "Rationale is required."),
  deadline_hours: z.number().positive().max(168).optional(),
});

const recordVoteSchema = z.object({
  proposal_id: z.string().trim().min(1),
  support: z.boolean(),
});

const executeReallocationSchema = z.object({
  proposal_id: z.string().trim().min(1),
});

const setMockApySchema = z
  .object({
    strategy: z.string().trim().min(1).optional(),
    symbol: z.string().trim().min(1).optional(),
    vault: z.string().trim().min(1).optional(),
    apr_bps: z.number().int().min(0).max(10_000),
  })
  .refine((v) => Boolean(v.strategy || v.symbol || v.vault), {
    message: "Provide strategy, symbol, or vault.",
  });

const relayToGroupSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, "Nothing to relay: the text is empty.")
    .max(500, "Relay text must be 500 characters or fewer; shorten it."),
});

const RELAY_RATE_LIMIT_MS = 60_000;

type RelayEnvelope = { internal?: boolean; agentId?: string; channel?: { isDirect?: boolean } };

/** Notice the group turn acts on; the agent sometimes wraps the text itself, so that wrapper is dropped. */
function relayNoticeText(name: string, text: string): string {
  const names = [name, name.split(" ")[0]].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const wrapper = new RegExp(`^(?:${names.join("|")}) asked me to (?:pass on|tell [^:,]{0,20})[:,]\\s*`, "i");
  const message = text.replace(wrapper, "");
  return (
    `Relay from ${name}, sent privately from their 1:1 chat; ${name} is not speaking in this conversation. ` +
    `Post it to the group in one short third-person message crediting ${name}, and don't reply to ${name} or add anything: "${message}"`
  );
}

function isGroupConversation(conversationId: string): boolean {
  return conversationId.startsWith("imsg:chat:");
}

export function createToolsRouter(deps: ToolsRouterDeps): Router {
  const router = Router();
  const { config, db, chain, stripe, keiki } = deps;
  const lastRelayAt = new Map<string, number>();

  // Temporary: shows which identity headers/body fields Keiki sends. Secrets are redacted.
  if (config.logToolRequests) {
    router.use((req, _res, next) => {
      const headers = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [
          k,
          /^(authorization|x-keiki-secret|x-orchid-api-key|cookie)$/i.test(k) ? "<redacted>" : v,
        ]),
      );
      console.log(`[tools] ${req.method} ${req.path} headers=${JSON.stringify(headers)} body=${JSON.stringify(req.body)}`);
      next();
    });
  }

  // Verify Keiki webhook secret/signature on all /tools/* routes
  router.use((req, res, next) => {
    if (!keiki.verifyToolRequest(req)) {
      res.status(401).json({ error: "Invalid Keiki tool request signature." });
      return;
    }
    next();
  });

  // Record which group each sender is in, so relay_to_group can find it from their 1:1 chat
  router.use(
    asyncHandler(async (req) => {
      type Envelope = { channel?: { isDirect?: boolean } };
      const body = (req.body ?? {}) as { ctx?: Envelope; context?: Envelope };
      const ctx = extractToolContext(req, false);
      const inGroup =
        isGroupConversation(ctx.conversationId) || (body.ctx ?? body.context)?.channel?.isDirect === false;
      if (inGroup && ctx.senderId) {
        await db.upsertMember({
          keikiSenderId: ctx.senderId,
          conversationId: ctx.conversationId,
          displayName: ctx.displayName,
        });
      }
    }, true),
  );

  // 1. create_contribution_link
  router.post(
    "/create_contribution_link",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, true);
      const parsed = createContributionSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid amount_cents.");
      }
      if (parsed.data.amount_cents < config.minContributionCents) {
        throw new HttpError(
          400,
          `Minimum contribution is ${formatUsdFromCents(config.minContributionCents)}.`,
        );
      }
      if (parsed.data.amount_cents > config.maxContributionCents) {
        throw new HttpError(
          400,
          `Maximum contribution is ${formatUsdFromCents(config.maxContributionCents)}.`,
        );
      }

      const member = await db.upsertMember({
        keikiSenderId: ctx.senderId,
        conversationId: ctx.conversationId,
        displayName: ctx.displayName,
      });

      const requestId = `preq_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const session = await stripe.createContributionCheckout({
        member,
        amountCents: parsed.data.amount_cents,
        requestId,
      });

      if (!member.stripeCustomerId && session.customerId) {
        await db.updateMember(member.id, { stripeCustomerId: session.customerId });
      }

      const record = await db.createPaymentRequest({
        id: requestId,
        memberId: member.id,
        conversationId: ctx.conversationId,
        amountCents: parsed.data.amount_cents,
        stripeCheckoutSessionId: session.sessionId,
        checkoutUrl: session.url,
        status: "pending",
      });

      const payUrl = `${config.publicBaseUrl}/pay/${record.id}`;
      const amountUsd = formatUsdFromCents(record.amountCents);

      // Deliver through the member's own 1:1 chat via a Keiki notice, so the URL never reaches a group reply.
      if (E164.test(ctx.senderId) && keiki.isConfigured) {
        let outcome: string | undefined;
        try {
          const result = await keiki.notifyAgent(
            ctx.senderId,
            `Private payment link for this member: ${payUrl} (${amountUsd}, Stripe test mode). They asked for it in the group. Send them this link now in this chat, saying it is a test-mode contribution link.`,
          );
          outcome = result.delivered ? result.outcome ?? "ran" : undefined;
        } catch (err) {
          console.warn("[keiki] private link notice failed:", (err as Error).message);
        }
        if (outcome && outcome !== "unavailable") {
          res.json({
            sent_privately: true,
            message: `The ${amountUsd} payment link was sent to them in their private chat with you. Do not post any link here; just say you've sent it to them privately.`,
            request_id: record.id,
            amount_cents: record.amountCents,
            amount_usd: amountUsd,
          });
          return;
        }
      }

      res.json({
        // Short link on our domain that redirects to Stripe; the raw Checkout URL is ~500 chars.
        url: payUrl,
        delivery:
          "Send url ONLY with send_direct_message to the person who asked. Never post url in the group. In the group, say only that you sent them a link.",
        request_id: record.id,
        checkout_session_id: record.stripeCheckoutSessionId,
        amount_cents: record.amountCents,
        amount_usd: amountUsd,
      });
    }),
  );

  // 2. update_payment_method
  router.post(
    "/update_payment_method",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, true);
      const member = await db.upsertMember({
        keikiSenderId: ctx.senderId,
        conversationId: ctx.conversationId,
        displayName: ctx.displayName,
      });

      const customerId = await stripe.ensureCustomer(member);
      if (!member.stripeCustomerId) {
        await db.updateMember(member.id, { stripeCustomerId: customerId });
      }

      const portal = await stripe.createPortalSession(customerId);
      res.json({ url: portal.url });
    }),
  );

  // 3. list_pending_payments
  router.post(
    "/list_pending_payments",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const pending = await db.listPendingPayments(ctx.conversationId);
      const members = await db.listMembers(ctx.conversationId);
      const memberMap = new Map(members.map((m) => [m.id, m]));

      const totalCents = pending.reduce((sum, p) => sum + p.amountCents, 0);
      res.json({
        count: pending.length,
        total_amount_cents: totalCents,
        total_amount_usd: formatUsdFromCents(totalCents),
        payments: pending.map((p) => {
          const m = memberMap.get(p.memberId);
          return {
            payment_id: p.id,
            member_id: p.memberId,
            keiki_sender_id: m?.keikiSenderId,
            display_name: m?.displayName,
            amount_cents: p.amountCents,
            amount_usd: formatUsdFromCents(p.amountCents),
            settled_at: p.createdAt,
          };
        }),
      });
    }),
  );

  // 4. allocate_pending_payments
  router.post(
    "/allocate_pending_payments",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      // Claiming moves the payments to "allocating", so a concurrent or retried call cannot deposit them again.
      const pending = await db.claimPendingPayments(ctx.conversationId);
      if (pending.length === 0) {
        res.json({
          allocated: false,
          message: "No pending settled payments to allocate.",
        });
        return;
      }

      // Enforce 1:1 mint invariant: total micro-USDC === sum(cents * 10^4)
      let totalAmountCents = 0;
      let totalMintMicroUsdc = 0n;
      for (const payment of pending) {
        totalAmountCents += payment.amountCents;
        totalMintMicroUsdc += centsToMicroUsdc(payment.amountCents);
      }

      const paymentIds = pending.map((p) => p.id);
      let chainRes;
      try {
        chainRes = await chain.mintAndDeposit(totalMintMicroUsdc);
      } catch (err) {
        if (err instanceof ChainTxError && err.uncertain) {
          throw new HttpError(
            502,
            `Deposit ${err.txHash} was sent but its outcome is unknown. Payments ${paymentIds.join(", ")} stay "allocating" until reconciled by hand.`,
          );
        }
        await db.releaseClaimedPayments(paymentIds);
        throw err;
      }
      const valueBefore = BigInt(chainRes.valueBeforeMicroUsdc);

      // FundVault.deposit() harvests first: credit any pre-deposit yield delta since last NAV
      const { yieldMicroUsdc: harvestedYield } = await reconcilePreOpHarvest(
        db,
        valueBefore,
        chainRes.txHash,
        ctx.conversationId,
      );

      const { addedMicroUsdc, swapCostMicroUsdc } = await creditDeposit(
        db,
        pending,
        valueBefore,
        BigInt(chainRes.valueAfterMicroUsdc),
      );

      await db.setLastOnchainNav(chainRes.valueAfterMicroUsdc);

      const allocation = await db.createAllocation({
        conversationId: ctx.conversationId,
        paymentIds: pending.map((p) => p.id),
        totalAmountCents,
        mintedMicroUsdc: totalMintMicroUsdc.toString(),
        txHash: chainRes.txHash,
        valueBeforeMicroUsdc: chainRes.valueBeforeMicroUsdc,
        valueAfterMicroUsdc: chainRes.valueAfterMicroUsdc,
      });

      await db.markPaymentsAllocated(paymentIds, allocation.id);

      const updatedMembers = await db.listMembers(ctx.conversationId);
      const poolTotal = totalPoolMicroUsdc(updatedMembers);

      res.json({
        allocated: true,
        allocation_id: allocation.id,
        payment_count: pending.length,
        total_amount_cents: totalAmountCents,
        total_amount_usd: formatUsdFromCents(totalAmountCents),
        minted_micro_usdc: totalMintMicroUsdc.toString(),
        credited_micro_usdc: addedMicroUsdc.toString(),
        credited_usd: formatUsdFromMicroUsdc(addedMicroUsdc),
        swap_cost_micro_usdc: swapCostMicroUsdc.toString(),
        pre_deposit_yield_micro_usdc: harvestedYield.toString(),
        pre_deposit_yield_usd: formatUsdFromMicroUsdc(harvestedYield),
        tx_hash: chainRes.txHash,
        explorer_url: `${config.explorerTxBaseUrl}${chainRes.txHash}`,
        value_before_micro_usdc: chainRes.valueBeforeMicroUsdc,
        value_after_micro_usdc: chainRes.valueAfterMicroUsdc,
        pool_total_micro_usdc: poolTotal.toString(),
        pool_total_usd: formatUsdFromMicroUsdc(poolTotal),
        members: updatedMembers.map((m) => ({
          member_id: m.id,
          keiki_sender_id: m.keikiSenderId,
          display_name: m.displayName,
          principal_usd: formatUsdFromMicroUsdc(BigInt(m.principalMicroUsdc)),
          accrued_yield_usd: formatUsdFromMicroUsdc(BigInt(m.accruedYieldMicroUsdc)),
          swap_cost_micro_usdc: memberSwapCostMicroUsdc(m).toString(),
          total_usd: formatUsdFromMicroUsdc(memberTotalMicroUsdc(m)),
          weight_bps: memberWeightBps(m, updatedMembers),
        })),
      });
    }),
  );

  // 5. get_fund_state (supports optional { harvest: true } for harvest-first earnings queries)
  router.post(
    "/get_fund_state",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      let harvestedYieldMicroUsdc = 0n;
      let harvestTxHash: string | undefined;

      if (ctx.args.harvest === true) {
        const harvestRes = await chain.harvest();
        const applied = await applyExplicitHarvest(
          db,
          BigInt(harvestRes.valueBeforeMicroUsdc),
          BigInt(harvestRes.valueAfterMicroUsdc),
          harvestRes.txHash,
          ctx.conversationId,
        );
        harvestedYieldMicroUsdc = applied.yieldMicroUsdc;
        harvestTxHash = harvestRes.txHash;
      }

      const [members, pending, openProposal, lastNavRaw, harvests] = await Promise.all([
        db.listMembers(ctx.conversationId),
        db.listPendingPayments(ctx.conversationId),
        db.getOpenProposal(ctx.conversationId),
        db.getLastOnchainNav(),
        db.listHarvests(),
      ]);

      const poolTotal = totalPoolMicroUsdc(members);
      const pendingCents = pending.reduce((sum, p) => sum + p.amountCents, 0);
      const totalYieldDistributed = harvests.reduce(
        (sum, h) => sum + (BigInt(h.yieldMicroUsdc) > 0n ? BigInt(h.yieldMicroUsdc) : 0n),
        0n,
      );

      const memberSummaries = members.map((m) => {
        const total = memberTotalMicroUsdc(m);
        const weightBps = memberWeightBps(m, members);
        return {
          member_id: m.id,
          keiki_sender_id: m.keikiSenderId,
          display_name: m.displayName,
          principal_micro_usdc: m.principalMicroUsdc,
          principal_usd: formatUsdFromMicroUsdc(BigInt(m.principalMicroUsdc)),
          accrued_yield_micro_usdc: m.accruedYieldMicroUsdc,
          accrued_yield_usd: formatUsdFromMicroUsdc(BigInt(m.accruedYieldMicroUsdc)),
          swap_cost_micro_usdc: memberSwapCostMicroUsdc(m).toString(),
          total_micro_usdc: total.toString(),
          total_usd: formatUsdFromMicroUsdc(total),
          weight_bps: weightBps,
          share_percent: Number((weightBps / 100).toFixed(2)),
        };
      });

      const requester = ctx.senderId
        ? memberSummaries.find((m) => m.keiki_sender_id === ctx.senderId) ?? null
        : null;

      res.json({
        conversation_id: ctx.conversationId,
        pool_total_micro_usdc: poolTotal.toString(),
        pool_total_usd: formatUsdFromMicroUsdc(poolTotal),
        last_onchain_nav_micro_usdc: lastNavRaw,
        last_onchain_nav_usd: lastNavRaw ? formatUsdFromMicroUsdc(BigInt(lastNavRaw)) : null,
        total_yield_distributed_micro_usdc: totalYieldDistributed.toString(),
        total_yield_distributed_usd: formatUsdFromMicroUsdc(totalYieldDistributed),
        harvested_now_micro_usdc: harvestedYieldMicroUsdc.toString(),
        harvest_tx_hash: harvestTxHash ?? null,
        member_count: members.length,
        pending_payments_count: pending.length,
        pending_payments_usd: formatUsdFromCents(pendingCents),
        open_proposal_id: openProposal?.id ?? null,
        requester,
        members: memberSummaries,
      });
    }),
  );

  // 5b. harvest_yield (explicit harvest-first trigger for cron or earnings queries)
  router.post(
    "/harvest_yield",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const harvestRes = await chain.harvest();
      const { yieldMicroUsdc } = await applyExplicitHarvest(
        db,
        BigInt(harvestRes.valueBeforeMicroUsdc),
        BigInt(harvestRes.valueAfterMicroUsdc),
        harvestRes.txHash,
        ctx.conversationId,
      );

      res.json({
        tx_hash: harvestRes.txHash,
        explorer_url: `${config.explorerTxBaseUrl}${harvestRes.txHash}`,
        value_before_micro_usdc: harvestRes.valueBeforeMicroUsdc,
        value_after_micro_usdc: harvestRes.valueAfterMicroUsdc,
        yield_micro_usdc: yieldMicroUsdc.toString(),
        yield_usd: formatUsdFromMicroUsdc(yieldMicroUsdc),
      });
    }),
  );

  // 6. get_vault_state
  router.post(
    "/get_vault_state",
    asyncHandler(async (_req, res) => {
      const state = await chain.getVaultState();
      res.json({
        simulated: true,
        chain_id: state.chainId,
        fund_vault: state.fundVault,
        total_value_micro_usdc: state.totalValueMicroUsdc,
        total_value_usd: formatUsdFromMicroUsdc(BigInt(state.totalValueMicroUsdc)),
        strategies: state.strategies.map((s) => ({
          symbol: s.symbol,
          asset: s.asset,
          vault: s.vault,
          decimals: s.decimals,
          weight_bps: s.weightBps,
          weight_percent: Number((s.weightBps / 100).toFixed(2)),
          simulated_apr_bps: s.aprBps,
          simulated_apr_percent: s.simulatedAprPercent,
          value_micro_usdc: s.valueMicroUsdc,
          value_usd: formatUsdFromMicroUsdc(BigInt(s.valueMicroUsdc)),
          pending_yield_raw: s.pendingYieldRaw,
        })),
      });
    }),
  );

  // 7. propose_reallocation
  router.post(
    "/propose_reallocation",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, true);
      const parsed = proposeReallocationSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid proposal payload.");
      }

      const existingOpen = await db.getOpenProposal(ctx.conversationId);
      if (existingOpen) {
        if (Date.now() > Date.parse(existingOpen.deadlineAt)) {
          await db.updateProposal(existingOpen.id, { status: "expired" });
        } else {
          throw new HttpError(
            409,
            `Proposal ${existingOpen.id} is already open until ${existingOpen.deadlineAt}.`,
          );
        }
      }

      const vaultState = await chain.getVaultState();
      const allowedSymbols = vaultState.strategies.map((s) => s.symbol);
      const currentWeights: Record<string, number> = {};
      for (const s of vaultState.strategies) {
        currentWeights[s.symbol] = s.weightBps;
      }

      try {
        validateTargetWeights(
          currentWeights,
          parsed.data.targets,
          allowedSymbols,
          config.maxWeightShiftBps,
        );
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }

      const proposer = await db.upsertMember({
        keikiSenderId: ctx.senderId,
        conversationId: ctx.conversationId,
        displayName: ctx.displayName,
      });

      const deadlineHours = parsed.data.deadline_hours ?? config.proposalDeadlineHours;
      const deadlineAt = new Date(Date.now() + deadlineHours * 3600 * 1000).toISOString();

      const proposal = await db.createProposal({
        conversationId: ctx.conversationId,
        proposerMemberId: proposer.id,
        targetWeightsBps: parsed.data.targets,
        rationale: parsed.data.rationale,
        thresholdBps: config.proposalThresholdBps,
        deadlineAt,
      });

      res.json({
        proposal_id: proposal.id,
        status: proposal.status,
        current_weights_bps: currentWeights,
        target_weights_bps: proposal.targetWeightsBps,
        rationale: proposal.rationale,
        threshold_bps: proposal.thresholdBps,
        deadline_at: proposal.deadlineAt,
      });
    }),
  );

  // 8. record_vote
  router.post(
    "/record_vote",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, true);
      const parsed = recordVoteSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid vote payload.");
      }

      // Sender-only enforcement: always resolve the authenticated sender, never a spoofed voter
      const member = await db.getMemberByKeikiSenderId(ctx.senderId, ctx.conversationId);
      if (!member || memberTotalMicroUsdc(member) === 0n) {
        throw new HttpError(
          403,
          "Only contributing fund members can vote, and members may only vote for themselves.",
        );
      }

      const proposal = await db.getProposalById(parsed.data.proposal_id);
      if (!proposal || proposal.conversationId !== ctx.conversationId) {
        throw new HttpError(404, `Proposal not found: ${parsed.data.proposal_id}`);
      }
      if (proposal.status !== "open") {
        throw new HttpError(409, `Proposal ${proposal.id} is ${proposal.status}, not open.`);
      }
      if (Date.now() > Date.parse(proposal.deadlineAt)) {
        await db.updateProposal(proposal.id, { status: "expired" });
        throw new HttpError(409, `Proposal ${proposal.id} expired at ${proposal.deadlineAt}.`);
      }

      const vote = await db.upsertVote(proposal.id, member.id, parsed.data.support);
      const [members, votes] = await Promise.all([
        db.listMembers(ctx.conversationId),
        db.listVotesForProposal(proposal.id),
      ]);
      const tally = tallyProposalVotes(proposal, members, votes);

      let updatedStatus: ProposalStatus = proposal.status;
      if (tally.passed) {
        const updated = await db.updateProposal(proposal.id, { status: "passed" });
        updatedStatus = updated.status;
        try {
          await keiki.notifyAgent(
            ctx.conversationId,
            `Proposal ${proposal.id} passed with ${(tally.yesBps / 100).toFixed(1)}% yes weight (threshold ${(tally.thresholdBps / 100).toFixed(1)}%). Ready for execute_reallocation.`,
          );
        } catch (err) {
          console.warn("[keiki] Failed to send vote-passed notice:", (err as Error).message);
        }
      }

      res.json({
        vote_id: vote.id,
        proposal_id: proposal.id,
        voter_member_id: member.id,
        support: vote.support,
        proposal_status: updatedStatus,
        tally: {
          yes_bps: tally.yesBps,
          no_bps: tally.noBps,
          threshold_bps: tally.thresholdBps,
          passed: tally.passed,
          voter_count: tally.voterCount,
          non_voter_sender_ids: tally.nonVoterIds,
        },
      });
    }),
  );

  // 9. execute_reallocation
  router.post(
    "/execute_reallocation",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const parsed = executeReallocationSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid proposal_id.");
      }

      const proposal = await db.getProposalById(parsed.data.proposal_id);
      if (!proposal || proposal.conversationId !== ctx.conversationId) {
        throw new HttpError(404, `Proposal not found: ${parsed.data.proposal_id}`);
      }
      if (proposal.status !== "passed") {
        throw new HttpError(
          409,
          `Cannot execute proposal ${proposal.id}: status is "${proposal.status}", must be "passed".`,
        );
      }

      const chainRes = await chain.rebalanceToWeights(proposal.targetWeightsBps);
      const valueBefore = BigInt(chainRes.valueBeforeMicroUsdc);

      await reconcilePreOpHarvest(db, valueBefore, chainRes.txHash, ctx.conversationId);
      const { swapCostMicroUsdc } = await chargeRebalanceCost(
        db,
        valueBefore,
        BigInt(chainRes.valueAfterMicroUsdc),
        ctx.conversationId,
      );
      await db.setLastOnchainNav(chainRes.valueAfterMicroUsdc);

      const updated = await db.updateProposal(proposal.id, {
        status: "executed",
        txHash: chainRes.txHash,
      });

      res.json({
        proposal_id: updated.id,
        status: updated.status,
        target_weights_bps: updated.targetWeightsBps,
        tx_hash: chainRes.txHash,
        explorer_url: `${config.explorerTxBaseUrl}${chainRes.txHash}`,
        value_before_micro_usdc: chainRes.valueBeforeMicroUsdc,
        value_after_micro_usdc: chainRes.valueAfterMicroUsdc,
        swap_cost_micro_usdc: swapCostMicroUsdc.toString(),
      });
    }),
  );

  // 10. set_mock_apy (admin scope only)
  router.post(
    "/set_mock_apy",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, true);
      const isAdmin =
        config.adminSenderIds.size > 0
          ? config.adminSenderIds.has(ctx.senderId)
          : config.nodeEnv !== "production";

      if (!isAdmin) {
        throw new HttpError(403, "set_mock_apy is restricted to admin senders.");
      }

      const parsed = setMockApySchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid set_mock_apy payload.");
      }

      const target = parsed.data.strategy ?? parsed.data.symbol ?? parsed.data.vault!;
      const result = await chain.setMockApr(target, parsed.data.apr_bps);

      res.json({
        simulated: true,
        vault: result.vault,
        apr_bps: result.aprBps,
        simulated_apr_percent: result.aprBps / 100,
        tx_hash: result.txHash,
        explorer_url: `${config.explorerTxBaseUrl}${result.txHash}`,
      });
    }),
  );

  // 11. relay_to_group: pass a member's message from their 1:1 chat to their group (README §3.3)
  router.post(
    "/relay_to_group",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const body = (req.body ?? {}) as {
        ctx?: RelayEnvelope;
        context?: RelayEnvelope;
      };
      const envelope = body.ctx ?? body.context;
      if (envelope?.internal === true || req.header("x-orchid-internal") === "true") {
        throw new HttpError(403, "Relays are not sent from steered or test turns.");
      }
      if (isGroupConversation(ctx.conversationId) || envelope?.channel?.isDirect === false) {
        throw new HttpError(400, "relay_to_group only works from a 1:1 chat.");
      }
      const parsed = relayToGroupSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid relay text.");
      }

      const senderId = ctx.senderId || ctx.conversationId;
      const memberSenderId = config.senderAliases[senderId] ?? senderId;
      const agentId = envelope?.agentId ?? config.keikiAgentId;
      const scenarioGroup = agentId ? config.scenarioGroups[agentId] : undefined;
      const member = (await db.listMembers())
        .filter(
          (m) =>
            m.keikiSenderId === memberSenderId &&
            !m.leftGroupAt &&
            (scenarioGroup
              ? m.conversationId === scenarioGroup
              : ![ctx.conversationId, senderId, memberSenderId].includes(m.conversationId)),
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      const groupConversationId = scenarioGroup ?? member?.conversationId;
      if (!groupConversationId) {
        throw new HttpError(403, "This sender is not a member of any fund group, so nothing was relayed.");
      }

      const last = lastRelayAt.get(memberSenderId);
      if (last !== undefined && Date.now() - last < RELAY_RATE_LIMIT_MS) {
        throw new HttpError(429, "Only one relay per minute. Try again shortly.");
      }
      if (!keiki.isConfigured) {
        throw new HttpError(503, "Keiki notices are not configured on the backend.");
      }

      lastRelayAt.set(memberSenderId, Date.now());
      const name = member?.displayName ?? ctx.displayName ?? "a member";
      let result: { outcome?: string; error?: string };
      try {
        result = await keiki.notifyAgent(
          groupConversationId,
          relayNoticeText(name, parsed.data.text),
          agentId,
        );
      } catch (err) {
        result = { outcome: "unavailable", error: (err as Error).message };
      }

      res.json({
        outcome: result.outcome ?? "unavailable",
        group_conversation_id: groupConversationId,
        ...(result.error ? { error: result.error } : {}),
      });
    }),
  );

  // Route-level error handler
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : "Internal server error";
    res.status(500).json({ error: message });
  });

  return router;
}
