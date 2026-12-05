import Stripe from "stripe";
import type { Member, ScenarioPool } from "../db/index.js";
import type { AppConfig } from "./config.js";

export interface CheckoutSessionResult {
  sessionId: string;
  url: string;
  customerId?: string;
}

export interface CreateCheckoutParams {
  member: Member;
  amountCents: number;
  requestId: string;
  agentId?: string;
  pool?: ScenarioPool;
  person?: string;
  collect?: boolean;
  title?: string;
  description?: string;
  attachCustomer?: boolean;
}

export interface StripeService {
  readonly isConfigured: boolean;
  readonly mode: "live" | "mock";
  ensureCustomer(member: Member): Promise<string>;
  createContributionCheckout(params: CreateCheckoutParams): Promise<CheckoutSessionResult>;
  createPortalSession(customerId: string): Promise<{ url: string }>;
  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event;
}

export class LiveStripeService implements StripeService {
  readonly mode = "live" as const;
  private readonly stripe?: Stripe;
  private readonly webhookSecret?: string;
  private readonly successUrl: string;
  private readonly cancelUrl: string;

  constructor(config: AppConfig) {
    if (config.stripeSecretKey) {
      if (config.stripeSecretKey.startsWith("sk_live_")) {
        throw new Error(
          "Live Stripe keys (sk_live_*) are blocked. This service only supports Stripe test mode (sk_test_*).",
        );
      }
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

  async createContributionCheckout(params: CreateCheckoutParams): Promise<CheckoutSessionResult> {
    const stripe = this.requireStripe();
    const attachCustomer = params.attachCustomer !== false;
    const customerId = attachCustomer ? await this.ensureCustomer(params.member) : undefined;
    const expiresAt = Math.floor(Date.now() / 1000) + 24 * 60 * 60;

    const metadata: Record<string, string> = {
      member_id: params.member.id,
      keiki_sender_id: params.member.keikiSenderId,
      conversation_id: params.member.conversationId,
      request_id: params.requestId,
    };
    if (params.agentId) metadata.agent_id = params.agentId;
    if (params.pool) metadata.pool = params.pool;
    if (params.person) metadata.person = params.person;
    if (params.collect !== undefined) metadata.collect = String(params.collect);

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      ...(customerId ? { customer: customerId } : {}),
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
              name: params.title ?? "Group Fund Contribution (Testnet)",
              description:
                params.description ??
                "1:1 mock USDC contribution to the group investment fund.",
            },
          },
        },
      ],
      metadata,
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

/**
 * In-memory mock Stripe service for local dev without Stripe API keys (`STRIPE_MODE=mock`).
 */
export class MockStripeService implements StripeService {
  readonly isConfigured = true;
  readonly mode = "mock" as const;
  private counter = 0;

  async ensureCustomer(member: Member): Promise<string> {
    return member.stripeCustomerId ?? `cus_mock_${member.id}`;
  }

  async createContributionCheckout(params: CreateCheckoutParams): Promise<CheckoutSessionResult> {
    this.counter += 1;
    const sessionId = `cs_mock_${this.counter}`;
    const customerId = await this.ensureCustomer(params.member);
    return {
      sessionId,
      url: `https://checkout.stripe.com/mock/${sessionId}`,
      customerId,
    };
  }

  async createPortalSession(customerId: string): Promise<{ url: string }> {
    return { url: `https://billing.stripe.com/mock/${customerId}` };
  }

  constructWebhookEvent(rawBody: Buffer, _signature: string): Stripe.Event {
    return JSON.parse(rawBody.toString("utf8")) as Stripe.Event;
  }
}

export function createStripeService(config: AppConfig): StripeService {
  if (config.stripeMode === "mock") {
    return new MockStripeService();
  }
  return new LiveStripeService(config);
}
