import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Database, ProposalStatus, ScenarioPool } from "../db/index.js";
import {
  applyExplicitHarvest,
  centsToMicroUsdc,
  formatUsdFromCents,
  formatUsdFromMicroUsdc,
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
import {
  computeTripNet,
  drawSecretSanta,
  getOrInitScenarioState,
  getOrSetGroup,
  purchaseSecretSantaGift,
  splitTripExpense,
} from "../services/scenarios.js";
import type { StripeService } from "../services/stripe.js";

export interface ToolsRouterDeps {
  config: AppConfig;
  db: Database;
  chain: ChainClient;
  stripe: StripeService;
  keiki: KeikiService;
}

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
  agentId?: string;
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

  const rawAgentId =
    ctx.agentId ??
    channel.agentId ??
    body.agent_id ??
    req.header("x-keiki-agent-id");
  const agentId = typeof rawAgentId === "string" && rawAgentId.trim()
    ? rawAgentId.trim()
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
    agentId,
    args: rawArgs as Record<string, unknown>,
  };
}

function asyncHandler(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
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

export function createToolsRouter(deps: ToolsRouterDeps): Router {
  const router = Router();
  const { config, db, chain, stripe, keiki } = deps;

  // Verify Keiki webhook secret/signature on all /tools/* routes
  router.use((req, res, next) => {
    if (!keiki.verifyToolRequest(req)) {
      res.status(401).json({ error: "Invalid Keiki tool request signature." });
      return;
    }
    next();
  });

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
        agentId: ctx.agentId,
        pool: "fund",
      });

      if (!member.stripeCustomerId && session.customerId) {
        await db.updateMember(member.id, { stripeCustomerId: session.customerId });
      }

      const record = await db.createPaymentRequest({
        id: requestId,
        memberId: member.id,
        conversationId: ctx.conversationId,
        agentId: ctx.agentId,
        pool: "fund",
        amountCents: parsed.data.amount_cents,
        stripeCheckoutSessionId: session.sessionId,
        checkoutUrl: session.url,
        status: "pending",
      });

      res.json({
        url: record.checkoutUrl,
        request_id: record.id,
        checkout_session_id: record.stripeCheckoutSessionId,
        amount_cents: record.amountCents,
        amount_usd: formatUsdFromCents(record.amountCents),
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
      const pending = (await db.listPendingPayments(ctx.conversationId)).filter(
        (p) => !p.pool || p.pool === "fund",
      );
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
      // Claiming moves pending fund payments to "allocating", so a concurrent or retried call cannot deposit them again.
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

      // Credit each member's principal 1:1
      for (const payment of pending) {
        const member = await db.getMemberById(payment.memberId);
        if (!member) continue;
        const nextPrincipal =
          BigInt(member.principalMicroUsdc) + centsToMicroUsdc(payment.amountCents);
        await db.updateMember(member.id, {
          principalMicroUsdc: nextPrincipal.toString(),
        });
      }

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

  // 11. send_payout (Group Fund withdrawal via FundVault.withdraw)
  const payoutLocks = new Map<string, Promise<void>>();
  async function withPayoutLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = payoutLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    payoutLocks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (payoutLocks.get(key) === tail) {
        payoutLocks.delete(key);
      }
    }
  }

  const sendPayoutSchema = z.object({
    person: z.string().trim().min(1).max(80).optional(),
    recipient: z.string().trim().min(1).max(80).optional(),
    amount_cents: z.number().int().positive().optional(),
    amountCents: z.number().int().positive().optional(),
    to_address: z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/, "to_address must be a valid 0x address.")
      .optional(),
    confirmed: z.boolean().optional(),
  });

  router.post(
    "/send_payout",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const parsed = sendPayoutSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid send_payout payload.");
      }

      const recipient = parsed.data.person ?? parsed.data.recipient ?? ctx.displayName ?? ctx.senderId;
      const amountCents = parsed.data.amount_cents ?? parsed.data.amountCents;
      if (!recipient) {
        throw new HttpError(400, "Provide person or recipient.");
      }
      if (!amountCents) {
        throw new HttpError(400, "Provide positive integer amount_cents or amountCents.");
      }
      if (chain.mode === "live" && !parsed.data.to_address) {
        throw new HttpError(400, "Provide recipient wallet to_address for live onchain payouts.");
      }

      if (parsed.data.confirmed === false) {
        const members = await db.listMembers(ctx.conversationId);
        const poolTotal = totalPoolMicroUsdc(members);
        const requestedMicro = centsToMicroUsdc(amountCents);
        if (requestedMicro > poolTotal) {
          throw new HttpError(
            400,
            `Requested payout (${formatUsdFromCents(amountCents)}) exceeds fund balance (${formatUsdFromMicroUsdc(poolTotal)}).`,
          );
        }
        res.json({
          status: "confirmation_required",
          action: {
            kind: "payout",
            person: recipient,
            amount_cents: amountCents,
            amount_usd: formatUsdFromCents(amountCents),
          },
          fund_balance_usd: formatUsdFromMicroUsdc(poolTotal),
          reply_to_confirm: "CONFIRM",
        });
        return;
      }

      const payload = await withPayoutLock(ctx.conversationId, async () => {
        const members = await db.listMembers(ctx.conversationId);
        const poolTotal = totalPoolMicroUsdc(members);
        const requestedMicro = centsToMicroUsdc(amountCents);
        if (requestedMicro > poolTotal) {
          throw new HttpError(
            400,
            `Requested payout (${formatUsdFromCents(amountCents)}) exceeds fund balance (${formatUsdFromMicroUsdc(poolTotal)}).`,
          );
        }

        const chainRes = await chain.withdraw(
          requestedMicro,
          parsed.data.to_address as `0x${string}` | undefined,
        );
        const valueBefore = BigInt(chainRes.valueBeforeMicroUsdc);
        await reconcilePreOpHarvest(db, valueBefore, chainRes.txHash, ctx.conversationId);

        // Deduct payout pro-rata across active members in this conversation
        const refreshedMembers = await db.listMembers(ctx.conversationId);
        const refreshedTotal = totalPoolMicroUsdc(refreshedMembers);
        if (refreshedTotal > 0n) {
          let remaining = requestedMicro;
          const active = refreshedMembers.filter((m) => memberTotalMicroUsdc(m) > 0n);
          for (let i = 0; i < active.length; i++) {
            const m = active[i];
            const mTotal = memberTotalMicroUsdc(m);
            const deduction =
              i === active.length - 1 ? remaining : (requestedMicro * mTotal) / refreshedTotal;
            remaining -= deduction;

            const curYield = BigInt(m.accruedYieldMicroUsdc);
            const curPrincipal = BigInt(m.principalMicroUsdc);
            const fromYield = deduction <= curYield ? deduction : curYield;
            const fromPrincipal = deduction - fromYield;
            await db.updateMember(m.id, {
              accruedYieldMicroUsdc: (curYield - fromYield).toString(),
              principalMicroUsdc: (curPrincipal > fromPrincipal ? curPrincipal - fromPrincipal : 0n).toString(),
            });
          }
        }

        await db.setLastOnchainNav(chainRes.valueAfterMicroUsdc);
        const updatedMembers = await db.listMembers(ctx.conversationId);
        const remainingPool = totalPoolMicroUsdc(updatedMembers);

        return {
          status: "recorded",
          recipient,
          to_address: parsed.data.to_address ?? null,
          amount_cents: amountCents,
          amount_usd: formatUsdFromCents(amountCents),
          amount_out_micro_usdc: chainRes.amountOutMicroUsdc,
          amount_out_usd: formatUsdFromMicroUsdc(BigInt(chainRes.amountOutMicroUsdc)),
          remaining_pool_micro_usdc: remainingPool.toString(),
          remaining_pool_usd: formatUsdFromMicroUsdc(remainingPool),
          tx_hash: chainRes.txHash,
          explorer_url: `${config.explorerTxBaseUrl}${chainRes.txHash}`,
        };
      });

      res.json(payload);
    }),
  );

  // 12. get_group (shared roster for Group Fund, Group Trip, Secret Santa)
  const getGroupSchema = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    members: z.array(z.string().trim().min(1).max(80)).min(2).max(30).optional(),
  });

  router.post(
    "/get_group",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const parsed = getGroupSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid get_group payload.");
      }
      try {
        const group = await getOrSetGroup(
          db,
          ctx.conversationId,
          parsed.data.name,
          parsed.data.members,
        );
        res.json(group);
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
    }),
  );

  // 13. get_balances (combined Fund, Santa pool, and Group Trip net balances)
  router.post(
    "/get_balances",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const [members, scenario, payments] = await Promise.all([
        db.listMembers(ctx.conversationId),
        getOrInitScenarioState(db, ctx.conversationId),
        db.listPayments(ctx.conversationId),
      ]);
      const fundPoolMicro = totalPoolMicroUsdc(members);
      const fundPoolCents = Number(fundPoolMicro / 10_000n);

      res.json({
        balance_cents: {
          fund: fundPoolCents,
          santa: scenario.santaPoolCents,
        },
        fund_pool_micro_usdc: fundPoolMicro.toString(),
        fund_pool_usd: formatUsdFromMicroUsdc(fundPoolMicro),
        santa_pool_cents: scenario.santaPoolCents,
        santa_pool_usd: formatUsdFromCents(scenario.santaPoolCents),
        trip_net: computeTripNet(scenario),
        expenses: scenario.expenses,
        gifts: scenario.gifts,
        payments: payments.map((p) => ({
          id: p.id,
          pool: p.pool ?? "fund",
          person: p.person,
          amount_cents: p.amountCents,
          amount_usd: formatUsdFromCents(p.amountCents),
          status: p.status,
        })),
      });
    }),
  );

  // 14. split_expense (Group Trip equal cent-accurate split)
  const splitExpenseSchema = z.object({
    description: z.string().trim().min(1).max(80),
    paidBy: z.string().trim().min(1).max(80).optional(),
    paid_by: z.string().trim().min(1).max(80).optional(),
    amountCents: z.number().int().positive().optional(),
    amount_cents: z.number().int().positive().optional(),
    participants: z.array(z.string().trim().min(1).max(80)).min(1).max(30),
  });

  router.post(
    "/split_expense",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const parsed = splitExpenseSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid split_expense payload.");
      }
      const paidBy = parsed.data.paidBy ?? parsed.data.paid_by;
      const amountCents = parsed.data.amountCents ?? parsed.data.amount_cents;
      if (!paidBy || !amountCents) {
        throw new HttpError(400, "Provide paidBy/paid_by and positive integer amountCents/amount_cents.");
      }
      try {
        const expense = await splitTripExpense(db, ctx.conversationId, {
          description: parsed.data.description,
          paidBy,
          amountCents,
          participants: parsed.data.participants,
        });
        res.json({
          id: expense.id,
          description: expense.description,
          paid_by: expense.paidBy,
          amount_cents: expense.amountCents,
          amount_usd: formatUsdFromCents(expense.amountCents),
          shares: expense.shares.map((s) => ({
            person: s.person,
            amount_cents: s.amountCents,
            amount_usd: formatUsdFromCents(s.amountCents),
          })),
        });
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
    }),
  );

  // 15. draw_secret_santa (derangement draw; never returns pairings)
  const drawSantaSchema = z.object({
    budgetCents: z.number().int().positive().optional(),
    budget_cents: z.number().int().positive().optional(),
  });

  router.post(
    "/draw_secret_santa",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const parsed = drawSantaSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid draw_secret_santa payload.");
      }
      const budgetCents = parsed.data.budgetCents ?? parsed.data.budget_cents;
      if (!budgetCents) {
        throw new HttpError(400, "Provide positive integer budgetCents or budget_cents.");
      }
      try {
        const result = await drawSecretSanta(db, ctx.conversationId, budgetCents);
        res.json(result);
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
    }),
  );

  // 16. request_payment (reuses Stripe Checkout + webhook settlement across Fund, Trip, Santa)
  const requestPaymentSchema = z.object({
    person: z.string().trim().min(1).max(80),
    payer_sender_id: z.string().trim().min(1).max(128).optional(),
    amountCents: z.number().int().positive().optional(),
    amount_cents: z.number().int().positive().optional(),
    pool: z.enum(["fund", "santa", "trip"]).optional(),
    collect: z.boolean().optional(),
    confirmed: z.boolean().optional(),
  });

  router.post(
    "/request_payment",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const parsed = requestPaymentSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid request_payment payload.");
      }
      const amountCents = parsed.data.amountCents ?? parsed.data.amount_cents;
      if (!amountCents) {
        throw new HttpError(400, "Provide positive integer amountCents or amount_cents.");
      }
      if (amountCents < config.minContributionCents) {
        throw new HttpError(
          400,
          `Minimum payment is ${formatUsdFromCents(config.minContributionCents)}.`,
        );
      }
      if (amountCents > config.maxContributionCents) {
        throw new HttpError(
          400,
          `Maximum payment is ${formatUsdFromCents(config.maxContributionCents)}.`,
        );
      }

      const pool: ScenarioPool = parsed.data.pool ?? "fund";
      const collect = parsed.data.collect ?? pool === "santa";
      const person = parsed.data.person;

      if (parsed.data.confirmed === false) {
        res.json({
          status: "confirmation_required",
          action: {
            kind: collect && pool === "santa" ? "santa_collection" : "payment_request",
            person,
            pool,
            collect,
            amount_cents: amountCents,
            amount_usd: formatUsdFromCents(amountCents),
          },
          reply_to_confirm: "CONFIRM",
        });
        return;
      }

      const personLower = person.trim().toLowerCase();
      const existingMembers = await db.listMembers(ctx.conversationId);
      const matchedMember = parsed.data.payer_sender_id
        ? existingMembers.find(
            (m) =>
              m.keikiSenderId.trim().toLowerCase() ===
              parsed.data.payer_sender_id!.trim().toLowerCase(),
          )
        : existingMembers.find(
            (m) =>
              m.displayName?.trim().toLowerCase() === personLower ||
              m.keikiSenderId.trim().toLowerCase() === personLower,
          );
      const isSelfRequest =
        Boolean(ctx.senderId) &&
        (ctx.displayName?.trim().toLowerCase() === personLower ||
          ctx.senderId?.trim().toLowerCase() === personLower ||
          (Boolean(parsed.data.payer_sender_id) &&
            ctx.senderId?.trim().toLowerCase() === parsed.data.payer_sender_id?.trim().toLowerCase()));

      const resolvedSenderId =
        parsed.data.payer_sender_id ?? (isSelfRequest && ctx.senderId ? ctx.senderId : undefined);
      if (
        pool === "fund" &&
        !resolvedSenderId &&
        (!matchedMember || matchedMember.keikiSenderId.startsWith("member:"))
      ) {
        throw new HttpError(
          400,
          "Fund contributions require an existing member, self-request, or payer_sender_id so voting weight stays linked to the payer.",
        );
      }

      const member =
        matchedMember && !matchedMember.keikiSenderId.startsWith("member:")
          ? matchedMember
          : await db.upsertMember({
              keikiSenderId: resolvedSenderId ?? `member:${personLower}`,
              conversationId: ctx.conversationId,
              displayName: person,
            });

      const titleByPool: Record<ScenarioPool, string> = {
        fund: "Group Fund Contribution (Testnet)",
        trip: `Group Trip Reimbursement — ${person} (Test Mode)`,
        santa: `Secret Santa Pool Collection — ${person} (Test Mode)`,
      };
      const descByPool: Record<ScenarioPool, string> = {
        fund: "1:1 mock USDC contribution to the group investment fund.",
        trip: "Group trip expense reimbursement via Stripe test mode.",
        santa: "Contribution to the group Secret Santa gift pool.",
      };

      const requestId = `preq_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const session = await stripe.createContributionCheckout({
        member,
        amountCents,
        requestId,
        agentId: ctx.agentId,
        pool,
        person,
        collect,
        title: titleByPool[pool],
        description: descByPool[pool],
        attachCustomer: isSelfRequest,
      });

      if (isSelfRequest && !member.stripeCustomerId && session.customerId) {
        await db.updateMember(member.id, { stripeCustomerId: session.customerId });
      }

      const record = await db.createPaymentRequest({
        id: requestId,
        memberId: member.id,
        conversationId: ctx.conversationId,
        agentId: ctx.agentId,
        pool,
        person,
        collect,
        amountCents,
        stripeCheckoutSessionId: session.sessionId,
        checkoutUrl: session.url,
        status: "pending",
      });

      res.json({
        status: "checkout_created",
        url: record.checkoutUrl,
        request_id: record.id,
        checkout_session_id: record.stripeCheckoutSessionId,
        pool,
        person,
        collect,
        amount_cents: record.amountCents,
        amount_usd: formatUsdFromCents(record.amountCents),
      });
    }),
  );

  // 17. purchase_gift (Secret Santa gift purchase against settled Santa pool)
  const purchaseGiftSchema = z.object({
    person: z.string().trim().min(1).max(80),
    item: z.string().trim().min(1).max(80),
    amountCents: z.number().int().positive().optional(),
    amount_cents: z.number().int().positive().optional(),
    confirmed: z.boolean().optional(),
  });

  router.post(
    "/purchase_gift",
    asyncHandler(async (req, res) => {
      const ctx = extractToolContext(req, false);
      const parsed = purchaseGiftSchema.safeParse(ctx.args);
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid purchase_gift payload.");
      }
      const amountCents = parsed.data.amountCents ?? parsed.data.amount_cents;
      if (!amountCents) {
        throw new HttpError(400, "Provide positive integer amountCents or amount_cents.");
      }
      try {
        const result = await purchaseSecretSantaGift(db, ctx.conversationId, {
          person: parsed.data.person,
          item: parsed.data.item,
          amountCents,
          confirmed: parsed.data.confirmed,
        });
        res.json(result);
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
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
