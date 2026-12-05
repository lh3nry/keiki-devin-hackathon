import { Router, type Request, type Response } from "express";
import type Stripe from "stripe";
import type { Database } from "../db/index.js";
import {
  applyRefundToMember,
  formatUsdFromCents,
  formatUsdFromMicroUsdc,
  memberTotalMicroUsdc,
  memberWeightBps,
} from "../services/accounting.js";
import { allocatePendingPayments, type AllocationOutcome } from "../services/allocation.js";
import type { ChainClient } from "../services/chain.js";
import type { AppConfig } from "../services/config.js";
import { isPhoneNumber, type KeikiService } from "../services/keiki.js";
import type { StripeService } from "../services/stripe.js";

export interface StripeWebhookDeps {
  db: Database;
  stripe: StripeService;
  keiki: KeikiService;
  chain: ChainClient;
  config: AppConfig;
}

type FollowUp = () => Promise<void>;

export function createStripeWebhookRouter(deps: StripeWebhookDeps): Router {
  const router = Router();

  router.post("/", async (req: Request, res: Response) => {
    const signature = req.header("stripe-signature");
    if (!signature) {
      res.status(400).json({ error: "Missing stripe-signature header." });
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: "Webhook route requires raw Buffer body." });
      return;
    }

    let event: Stripe.Event;
    try {
      event = deps.stripe.constructWebhookEvent(req.body, signature);
    } catch (err) {
      res.status(400).json({
        error: `Webhook signature verification failed: ${(err as Error).message}`,
      });
      return;
    }

    // Express 4 does not catch async rejections, so every await must stay inside this try.
    try {
      if (await deps.db.hasProcessedStripeEvent(event.id)) {
        res.status(200).json({ received: true, duplicate: true });
        return;
      }
      const followUp = await handleStripeEvent(event, deps);
      await deps.db.markStripeEventProcessed(event.id, event.type);
      res.status(200).json({ received: true, event_id: event.id, type: event.type });
      // Runs after Stripe has its 200: the Sepolia deposit takes longer than Stripe's webhook timeout.
      if (followUp) {
        followUp().catch((err) => console.error("[stripe] follow-up failed:", (err as Error).message));
      }
    } catch (err) {
      if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
    }
  });

  return router;
}

async function safeNotify(keiki: KeikiService, conversationId: string, text: string): Promise<void> {
  try {
    await keiki.notifyAgent(conversationId, text);
  } catch (err) {
    console.warn(`[keiki] Failed to send notice to ${conversationId}:`, (err as Error).message);
  }
}

async function handleStripeEvent(event: Stripe.Event, deps: StripeWebhookDeps): Promise<FollowUp | void> {
  const { db, keiki } = deps;

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (
        event.type === "checkout.session.completed" &&
        session.payment_status &&
        session.payment_status !== "paid"
      ) {
        // Async payment method (e.g. bank debit) not settled yet; wait for async_payment_succeeded
        return;
      }

      const meta = session.metadata ?? {};
      const requestId = meta.request_id;
      const reqRecord = requestId
        ? await db.getPaymentRequestById(requestId)
        : await db.getPaymentRequestByCheckoutId(session.id);

      const memberId = meta.member_id ?? reqRecord?.memberId;
      const conversationId = meta.conversation_id ?? reqRecord?.conversationId;
      const amountCents = session.amount_total ?? reqRecord?.amountCents ?? 0;

      if (!memberId || !conversationId || amountCents <= 0) {
        console.warn(`[stripe] ${event.type} missing metadata/amount`, session.id);
        return;
      }

      if (reqRecord) {
        await db.updatePaymentRequestStatus(reqRecord.id, "completed");
      }

      const paymentIntentId =
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : session.payment_intent?.id;

      await db.createPayment({
        stripeEventId: event.id,
        stripeCheckoutSessionId: session.id,
        stripePaymentIntentId: paymentIntentId,
        paymentRequestId: reqRecord?.id,
        memberId,
        conversationId,
        amountCents,
        status: "settled",
      });

      return () => onPaymentSettled(deps, memberId, conversationId, amountCents);
    }

    case "checkout.session.expired": {
      const session = event.data.object as Stripe.Checkout.Session;
      const meta = session.metadata ?? {};
      const reqRecord = meta.request_id
        ? await db.getPaymentRequestById(meta.request_id)
        : await db.getPaymentRequestByCheckoutId(session.id);

      if (reqRecord) {
        await db.updatePaymentRequestStatus(reqRecord.id, "expired");
      }

      const conversationId = meta.conversation_id ?? reqRecord?.conversationId;
      const memberId = meta.member_id ?? reqRecord?.memberId;
      const amountCents = session.amount_total ?? reqRecord?.amountCents ?? 0;

      if (conversationId) {
        const member = memberId ? await db.getMemberById(memberId) : null;
        const label = member?.displayName ?? member?.keikiSenderId ?? memberId ?? "member";
        await safeNotify(
          keiki,
          conversationId,
          `Payment link ${session.id} (${formatUsdFromCents(amountCents)}) for ${label} expired unpaid.`,
        );
      }
      return;
    }

    case "charge.refunded": {
      const charge = event.data.object as Stripe.Charge;
      const paymentIntentId =
        typeof charge.payment_intent === "string"
          ? charge.payment_intent
          : charge.payment_intent?.id;
      if (!paymentIntentId) return;

      const payment = await db.getPaymentByPaymentIntentId(paymentIntentId);
      if (!payment) return;

      const wasAllocated = payment.status === "allocated";
      const refundCents =
        charge.amount_refunded && charge.amount_refunded > 0
          ? Math.min(charge.amount_refunded, payment.amountCents)
          : payment.amountCents;

      await db.updatePaymentStatus(payment.id, "refunded");
      if (wasAllocated) {
        await applyRefundToMember(db, payment.memberId, refundCents);
      }

      const member = await db.getMemberById(payment.memberId);
      const label = member?.displayName ?? member?.keikiSenderId ?? payment.memberId;
      const detail = wasAllocated
        ? "Member principal was reduced off-chain; onchain withdrawal may be required."
        : "Excluded from pending allocations.";
      await safeNotify(
        keiki,
        payment.conversationId,
        `Payment ${payment.id} (${formatUsdFromCents(refundCents)}) from ${label} was refunded. ${detail}`,
      );
      return;
    }

    case "charge.dispute.created": {
      const dispute = event.data.object as Stripe.Dispute;
      const paymentIntentId =
        typeof dispute.payment_intent === "string"
          ? dispute.payment_intent
          : dispute.payment_intent?.id;
      if (!paymentIntentId) return;

      const payment = await db.getPaymentByPaymentIntentId(paymentIntentId);
      if (!payment) return;

      await db.updatePaymentStatus(payment.id, "disputed");
      const member = await db.getMemberById(payment.memberId);
      const label = member?.displayName ?? member?.keikiSenderId ?? payment.memberId;
      await safeNotify(
        keiki,
        payment.conversationId,
        `Dispute opened on payment ${payment.id} (${formatUsdFromCents(payment.amountCents)}) from ${label}.`,
      );
      return;
    }

    case "charge.dispute.closed": {
      const dispute = event.data.object as Stripe.Dispute;
      const paymentIntentId =
        typeof dispute.payment_intent === "string"
          ? dispute.payment_intent
          : dispute.payment_intent?.id;
      if (!paymentIntentId) return;

      const payment = await db.getPaymentByPaymentIntentId(paymentIntentId);
      if (!payment) return;

      const member = await db.getMemberById(payment.memberId);
      const label = member?.displayName ?? member?.keikiSenderId ?? payment.memberId;

      if (dispute.status === "won") {
        const restoredStatus = payment.allocationId ? "allocated" : "settled";
        await db.updatePaymentStatus(payment.id, restoredStatus);
        await safeNotify(
          keiki,
          payment.conversationId,
          `Dispute on payment ${payment.id} (${formatUsdFromCents(payment.amountCents)}) from ${label} was won; status restored to ${restoredStatus}.`,
        );
      } else {
        await safeNotify(
          keiki,
          payment.conversationId,
          `Dispute on payment ${payment.id} (${formatUsdFromCents(payment.amountCents)}) from ${label} closed with status "${dispute.status}".`,
        );
      }
      return;
    }

    default:
      return;
  }
}

/** Invests a settled payment, then tells the payer privately and posts a recap in the group. */
async function onPaymentSettled(
  deps: StripeWebhookDeps,
  memberId: string,
  conversationId: string,
  amountCents: number,
): Promise<void> {
  const { db, chain, keiki, config } = deps;
  const amount = formatUsdFromCents(amountCents);

  let out: AllocationOutcome | null = null;
  let failed = false;
  if (config.autoAllocate) {
    try {
      out = await allocatePendingPayments(db, chain, conversationId);
    } catch (err) {
      failed = true;
      console.error("[stripe] auto-allocation failed:", (err as Error).message);
    }
  }

  const member = (out?.members.find((m) => m.id === memberId)) ?? (await db.getMemberById(memberId));
  const phone = member && isPhoneNumber(member.keikiSenderId) ? member.keikiSenderId : undefined;
  const txUrl = out ? `${config.explorerTxBaseUrl}${out.chain.txHash}` : undefined;

  if (phone) {
    let text: string;
    if (out && member) {
      const share = (memberWeightBps(member, out.members) / 100).toFixed(1);
      text = `Payment received: ${amount} from this member was invested in the fund (Stripe test mode, mock USDC on Sepolia). Their balance is now ${formatUsdFromMicroUsdc(memberTotalMicroUsdc(member))}, ${share}% of the pool. Tx: ${txUrl}. Tell them in this chat.`;
    } else if (failed) {
      text = `Payment received: ${amount} from this member arrived, but investing it failed and will be retried. Tell them in this chat that their payment arrived safely.`;
    } else {
      text = `Payment received: ${amount} from this member arrived and is waiting to be invested. Tell them in this chat.`;
    }
    await safeNotify(keiki, phone, text);
  }

  if (out && config.keikiGroupConversationId) {
    const name = member?.displayName ?? (phone ? `…${phone.slice(-4)}` : "A member");
    const contributors = out.members.filter((m) => memberTotalMicroUsdc(m) > 0n).length;
    let split = "";
    try {
      const state = await chain.getVaultState();
      split = ", invested " + state.strategies.map((s) => `${s.symbol} ${(s.weightBps / 100).toFixed(1)}%`).join(" / ");
    } catch (err) {
      console.warn("[stripe] could not read weights for recap:", (err as Error).message);
    }
    const text = `${name} added ${amount} to the fund. Pool is now ${formatUsdFromMicroUsdc(out.poolTotalMicroUsdc)} across ${contributors} member${contributors === 1 ? "" : "s"}${split} (simulated APYs, test mode). Tx: ${txUrl}`;
    await postToGroup(keiki, config.keikiGroupConversationId, text, `alloc-${out.allocation.id}`);
  }
}

/** Posts `text` in the group verbatim, or, where the messaging API cannot reach it (agent iMessage lines), asks the agent to post it. */
export async function postToGroup(
  keiki: KeikiService,
  groupId: string,
  text: string,
  idempotencyKey: string,
): Promise<void> {
  try {
    await keiki.sendMessage(groupId, text, idempotencyKey);
    return;
  } catch (err) {
    console.warn("[keiki] group message failed, falling back to a notice:", (err as Error).message);
  }
  try {
    const result = await keiki.notifyAgent(
      groupId,
      `Post this update in this group chat now, word for word: "${text}"`,
    );
    if (result.outcome === "unavailable") console.warn("[keiki] group recap notice unavailable for", groupId);
  } catch (err) {
    console.warn("[keiki] group recap failed:", (err as Error).message);
  }
}
