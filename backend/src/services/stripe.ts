import Stripe from "stripe";
import type { Member } from "../db/index.js";
import type { AppConfig } from "./config.js";

export interface CheckoutSessionResult {
  sessionId: string;
  url: string;
  customerId: string;
}

export interface StripeService {
  readonly isConfigured: boolean;
  ensureCustomer(member: Member): Promise<string>;
  createContributionCheckout(params: {
    member: Member;
    amountCents: number;
    requestId: string;
  }): Promise<CheckoutSessionResult>;
  createPortalSession(customerId: string): Promise<{ url: string }>;
  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event;
}

export class LiveStripeService implements StripeService {
  private readonly stripe?: Stripe;
  private readonly webhookSecret?: string;
  private readonly successUrl: string;
  private readonly cancelUrl: string;

  constructor(config: AppConfig) {
    if (config.stripeSecretKey) {
      this.stripe = new Stripe(config.stripeSecretKey);
    }
    this.webhookSecret = config.stripeWebhookSecret;
    this.successUrl = config.stripeSuccessUrl;
    this.cancelUrl = config.stripeCancelUrl;
  }

  get isConfigured(): boolean {
    return Boolean(this.stripe);
  }

  private requireStripe(): Stripe {
    if (!this.stripe) {
      throw new Error("STRIPE_SECRET_KEY is not configured.");
    }
    return this.stripe;
  }

  async ensureCustomer(member: Member): Promise<string> {
    if (member.stripeCustomerId) return member.stripeCustomerId;
    const stripe = this.requireStripe();
    const customer = await stripe.customers.create({
      name: member.displayName ?? member.keikiSenderId,
      metadata: {
        member_id: member.id,
        keiki_sender_id: member.keikiSenderId,
        conversation_id: member.conversationId,
      },
    });
    return customer.id;
  }

  async createContributionCheckout(params: {
    member: Member;
    amountCents: number;
    requestId: string;
  }): Promise<CheckoutSessionResult> {
    const stripe = this.requireStripe();
    const customerId = await this.ensureCustomer(params.member);
    const expiresAt = Math.floor(Date.now() / 1000) + 24 * 60 * 60;

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer: customerId,
      expires_at: expiresAt,
      success_url: this.successUrl,
      cancel_url: this.cancelUrl,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: params.amountCents,
            product_data: {
              name: "Group Fund Contribution (Testnet)",
              description: "1:1 mock USDC contribution to the group investment fund.",
            },
          },
        },
      ],
      metadata: {
        member_id: params.member.id,
        keiki_sender_id: params.member.keikiSenderId,
        conversation_id: params.member.conversationId,
        request_id: params.requestId,
      },
    });

    if (!session.url) {
      throw new Error("Stripe Checkout Session did not return a URL.");
    }

    return {
      sessionId: session.id,
      url: session.url,
      customerId,
    };
  }

  async createPortalSession(customerId: string): Promise<{ url: string }> {
    const stripe = this.requireStripe();
    const portal = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: this.successUrl,
    });
    return { url: portal.url };
  }

  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event {
    const stripe = this.requireStripe();
    if (!this.webhookSecret) {
      throw new Error("STRIPE_WEBHOOK_SECRET is not configured.");
    }
    return stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
  }
}
