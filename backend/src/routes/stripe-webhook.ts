import { Router, type Request, type Response } from "express";
import type Stripe from "stripe";
import type { Database, ScenarioPool } from "../db/index.js";
import { applyRefundToMember, formatUsdFromCents } from "../services/accounting.js";
import type { KeikiService } from "../services/keiki.js";
import { creditSantaPool, debitSantaPool } from "../services/scenarios.js";
import type { StripeService } from "../services/stripe.js";

export interface StripeWebhookDeps {
  db: Database;
  stripe: StripeService;
  keiki: KeikiService;
}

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
      await handleStripeEvent(event, deps);
      await deps.db.markStripeEventProcessed(event.id, event.type);
      res.status(200).json({ received: true, event_id: event.id, type: event.type });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  return router;
}

async function safeNotify(
  keiki: KeikiService,
  conversationId: string,
  text: string,
  agentId?: string,
): Promise<void> {
  try {
    await keiki.notifyAgent(conversationId, text, agentId);
  } catch (err) {
    console.warn(`[keiki] Failed to send notice to ${conversationId}:`, (err as Error).message);
  }
}

async function handleStripeEvent(event: Stripe.Event, deps: StripeWebhookDeps): Promise<void> {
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
      const agentId = meta.agent_id ?? reqRecord?.agentId;
      const pool = (meta.pool as ScenarioPool | undefined) ?? reqRecord?.pool;
      const person = meta.person ?? reqRecord?.person;
      const collect =
        meta.collect !== undefined ? meta.collect === "true" : reqRecord?.collect;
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
        agentId,
        pool,
        person,
        collect,
        amountCents,
        status: "settled",
      });

      let noticeSuffix = "";
      if (pool === "santa" && collect !== false) {
        const santaPoolCents = await creditSantaPool(db, conversationId, amountCents);
        noticeSuffix = ` Credited Secret Santa pool (now ${formatUsdFromCents(santaPoolCents)}).`;
      } else if (pool === "trip") {
        noticeSuffix = " Trip reimbursement settled.";
      }

      const member = await db.getMemberById(memberId);
      const label = person ?? member?.displayName ?? member?.keikiSenderId ?? memberId;
      await safeNotify(
        keiki,
        conversationId,
        `Payment ${session.id} ${formatUsdFromCents(amountCents)} from ${label} settled.${noticeSuffix}`,
        agentId,
      );
      return;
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
      const agentId = meta.agent_id ?? reqRecord?.agentId;
      const memberId = meta.member_id ?? reqRecord?.memberId;
      const amountCents = session.amount_total ?? reqRecord?.amountCents ?? 0;

      if (conversationId) {
        const member = memberId ? await db.getMemberById(memberId) : null;
        const label = member?.displayName ?? member?.keikiSenderId ?? memberId ?? "member";
        await safeNotify(
          keiki,
          conversationId,
          `Payment link ${session.id} (${formatUsdFromCents(amountCents)}) for ${label} expired unpaid.`,
          agentId,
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
      const isSantaCollection = payment.pool === "santa" && payment.collect !== false;
      const shouldDebitSanta =
        isSantaCollection && payment.status !== "refunded" && payment.status !== "disputed";
      const refundCents =
        charge.amount_refunded && charge.amount_refunded > 0
          ? Math.min(charge.amount_refunded, payment.amountCents)
          : payment.amountCents;

      await db.updatePaymentStatus(payment.id, "refunded");
      if (wasAllocated) {
        await applyRefundToMember(db, payment.memberId, refundCents);
      }
      let santaDetail = "";
      if (shouldDebitSanta) {
        const remainingSanta = await debitSantaPool(db, payment.conversationId, refundCents);
        santaDetail = ` Secret Santa pool reduced to ${formatUsdFromCents(remainingSanta)}.`;
      }

      const member = await db.getMemberById(payment.memberId);
      const label = payment.person ?? member?.displayName ?? member?.keikiSenderId ?? payment.memberId;
      const detail = wasAllocated
        ? "Member principal was reduced off-chain; onchain withdrawal may be required."
        : isSantaCollection
          ? santaDetail.trim()
          : "Excluded from pending allocations.";
      await safeNotify(
        keiki,
        payment.conversationId,
        `Payment ${payment.id} (${formatUsdFromCents(refundCents)}) from ${label} was refunded.${detail ? ` ${detail}` : ""}`,
        payment.agentId,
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

      const isSantaCollection = payment.pool === "santa" && payment.collect !== false;
      const shouldDebitSanta =
        isSantaCollection && payment.status !== "disputed" && payment.status !== "refunded";
      const disputedCents =
        dispute.amount && dispute.amount > 0
          ? Math.min(dispute.amount, payment.amountCents)
          : payment.amountCents;

      await db.updatePaymentStatus(payment.id, "disputed");
      let santaSuffix = "";
      if (shouldDebitSanta) {
        const remainingSanta = await debitSantaPool(db, payment.conversationId, disputedCents);
        santaSuffix = ` Secret Santa pool reduced to ${formatUsdFromCents(remainingSanta)}.`;
      }
      const member = await db.getMemberById(payment.memberId);
      const label = payment.person ?? member?.displayName ?? member?.keikiSenderId ?? payment.memberId;
      await safeNotify(
        keiki,
        payment.conversationId,
        `Dispute opened on payment ${payment.id} (${formatUsdFromCents(disputedCents)}) from ${label}.${santaSuffix}`,
        payment.agentId,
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
      const disputedCents =
        dispute.amount && dispute.amount > 0
          ? Math.min(dispute.amount, payment.amountCents)
          : payment.amountCents;

      if (dispute.status === "won") {
        const wasDisputed = payment.status === "disputed";
        const restoredStatus = payment.allocationId ? "allocated" : "settled";
        await db.updatePaymentStatus(payment.id, restoredStatus);
        if (wasDisputed && payment.pool === "santa" && payment.collect !== false) {
          await creditSantaPool(db, payment.conversationId, disputedCents);
        }
        await safeNotify(
          keiki,
          payment.conversationId,
          `Dispute on payment ${payment.id} (${formatUsdFromCents(payment.amountCents)}) from ${label} was won; status restored to ${restoredStatus}.`,
          payment.agentId,
        );
      } else {
        await safeNotify(
          keiki,
          payment.conversationId,
          `Dispute on payment ${payment.id} (${formatUsdFromCents(payment.amountCents)}) from ${label} closed with status "${dispute.status}".`,
          payment.agentId,
        );
      }
      return;
    }

    default:
      return;
  }
}
