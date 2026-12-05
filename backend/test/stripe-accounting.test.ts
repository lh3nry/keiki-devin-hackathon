import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import Stripe from "stripe";
import { createApp } from "../src/app.js";
import { JsonFileDatabase } from "../src/db/index.js";
import { MockChainClient } from "../src/services/chain.js";
import type { AppConfig } from "../src/services/config.js";
import { HttpKeikiService, type KeikiService } from "../src/services/keiki.js";
import { LiveStripeService, MockStripeService } from "../src/services/stripe.js";

const TEST_WEBHOOK_SECRET = "whsec_test_secret_1234567890abcdef";
const TEST_STRIPE_KEY = "sk_test_1234567890abcdef";

class RecordingKeikiService implements KeikiService {
  readonly isConfigured = true;
  readonly notices: Array<{ conversationId: string; text: string }> = [];

  async notifyAgent(conversationId: string, text: string) {
    this.notices.push({ conversationId, text });
    return { delivered: true, status: 200 };
  }

  async startConversation() {}

  async sendMessage() {}


  verifyToolRequest(): boolean {
    return true;
  }
}

function makeConfig(dbFilePath: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    nodeEnv: "test",
    publicBaseUrl: "http://localhost:3000",
    dbDriver: "json",
    dbFilePath,
    stripeMode: "mock",
    stripeSecretKey: TEST_STRIPE_KEY,
    stripeWebhookSecret: TEST_WEBHOOK_SECRET,
    stripeSuccessUrl: "http://localhost:3000/stripe/success",
    stripeCancelUrl: "http://localhost:3000/stripe/cancel",
    minContributionCents: 100,
    maxContributionCents: 50_000,
    keikiApiBaseUrl: "https://onkeiki.com",
    adminSenderIds: new Set(["admin_1"]),
    chainMode: "mock",
    sepoliaRpcUrl: "http://127.0.0.1:8545",
    explorerTxBaseUrl: "https://sepolia.etherscan.io/tx/",
    proposalThresholdBps: 5100,
    proposalDeadlineHours: 24,
    maxWeightShiftBps: 5000,
    ...overrides,
  };
}

describe("LiveStripeService security & real webhook signature verification", () => {
  it("blocks sk_live_ keys to enforce test mode only", () => {
    assert.throws(
      () =>
        new LiveStripeService(
          makeConfig("/tmp/unused.json", {
            stripeMode: "live",
            stripeSecretKey: "sk_live_not_allowed",
          }),
        ),
      /test mode/i,
    );
  });

  it("verifies real Stripe HMAC webhook signatures and rejects bad/tampered payloads", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-stripe-sig-"));
    const dbPath = path.join(tmpDir, "db.json");
    const db = new JsonFileDatabase(dbPath);
    await db.init();

    const config = makeConfig(dbPath, { stripeMode: "live" });
    const stripeService = new LiveStripeService(config);
    const keiki = new RecordingKeikiService();
    const chain = new MockChainClient();

    const app = createApp({ config, db, chain, stripe: stripeService, keiki });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const member = await db.upsertMember({
        keikiSenderId: "alice",
        conversationId: "tg:sig",
        displayName: "Alice",
      });

      const payload = JSON.stringify({
        id: "evt_real_sig_1",
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_test_sig_1",
            payment_status: "paid",
            amount_total: 2500,
            payment_intent: "pi_sig_1",
            metadata: {
              member_id: member.id,
              conversation_id: "tg:sig",
            },
          },
        },
      });

      // 1. Invalid signature -> 400
      const badRes = await fetch(`${baseUrl}/stripe/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=deadbeef" },
        body: payload,
      });
      assert.equal(badRes.status, 400);

      // 2. Real Stripe test header signature -> 200 and payment settled
      const stripeSdk = new Stripe(TEST_STRIPE_KEY);
      const validHeader = stripeSdk.webhooks.generateTestHeaderString({
        payload,
        secret: TEST_WEBHOOK_SECRET,
      });

      const okRes = await fetch(`${baseUrl}/stripe/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": validHeader },
        body: payload,
      });
      assert.equal(okRes.status, 200);

      const pending = await db.listPendingPayments("tg:sig");
      assert.equal(pending.length, 1);
      assert.equal(pending[0].amountCents, 2500);
      assert.equal(keiki.notices.length, 0); // no phone number on file, so no private notice
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Stripe lifecycle events, limits, and checkout pages", () => {
  let tmpDir: string;
  let server: http.Server;
  let baseUrl: string;
  let db: JsonFileDatabase;
  let chain: MockChainClient;
  let keiki: RecordingKeikiService;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-stripe-life-"));
    const dbPath = path.join(tmpDir, "db.json");
    db = new JsonFileDatabase(dbPath);
    await db.init();
    chain = new MockChainClient();
    keiki = new RecordingKeikiService();
    const config = makeConfig(dbPath);
    const app = createApp({ config, db, chain, stripe: new MockStripeService(), keiki });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function sendWebhook(event: Record<string, unknown>) {
    return fetch(`${baseUrl}/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": "mock_sig" },
      body: JSON.stringify(event),
    });
  }

  async function postTool(name: string, body: unknown) {
    const res = await fetch(`${baseUrl}/tools/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  }

  it("serves built-in /stripe/success and /stripe/cancel HTML pages", async () => {
    const ok = await fetch(`${baseUrl}/stripe/success`);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Contribution received/);

    const cancel = await fetch(`${baseUrl}/stripe/cancel`);
    assert.equal(cancel.status, 200);
    assert.match(await cancel.text(), /Payment cancelled/);
  });

  it("enforces min/max contribution limits", async () => {
    const tooHigh = await postTool("create_contribution_link", {
      ctx: { channel: { userId: "u1", conversationId: "tg:lim" } },
      input: { amount_cents: 100_000 }, // max is 50_000 in test config
    });
    assert.equal(tooHigh.status, 400);
    assert.match(tooHigh.json.error, /Maximum contribution/);
  });

  it("handles expired sessions, async payments, refunds (pending & allocated), and disputes", async () => {
    // Create link and expire it
    const link1 = await postTool("create_contribution_link", {
      ctx: { channel: { userId: "+15550000003", conversationId: "tg:life", userName: "Carol" } },
      input: { amount_cents: 2000 },
    });
    assert.equal(link1.status, 200);

    const expRes = await sendWebhook({
      id: "evt_exp_1",
      type: "checkout.session.expired",
      data: {
        object: {
          id: link1.json.checkout_session_id,
          amount_total: 2000,
          metadata: { request_id: link1.json.request_id, conversation_id: "tg:life" },
        },
      },
    });
    assert.equal(expRes.status, 200);
    const reqAfter = await db.getPaymentRequestById(link1.json.request_id);
    assert.equal(reqAfter?.status, "expired");

    // Unpaid async checkout should NOT settle until async_payment_succeeded
    const carol = (await db.getMemberByKeikiSenderId("+15550000003", "tg:life"))!;
    await sendWebhook({
      id: "evt_unpaid_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_async_1",
          payment_status: "unpaid",
          amount_total: 3000,
          payment_intent: "pi_async_1",
          metadata: { member_id: carol.id, conversation_id: "tg:life" },
        },
      },
    });
    assert.equal((await db.listPendingPayments("tg:life")).length, 0);

    await sendWebhook({
      id: "evt_async_ok_1",
      type: "checkout.session.async_payment_succeeded",
      data: {
        object: {
          id: "cs_async_1",
          payment_status: "paid",
          amount_total: 3000,
          payment_intent: "pi_async_1",
          metadata: { member_id: carol.id, conversation_id: "tg:life" },
        },
      },
    });
    assert.equal((await db.listPendingPayments("tg:life")).length, 1);

    // Refund while still pending -> excluded from pending payments
    await sendWebhook({
      id: "evt_refund_pending",
      type: "charge.refunded",
      data: { object: { payment_intent: "pi_async_1", amount_refunded: 3000 } },
    });
    assert.equal((await db.listPendingPayments("tg:life")).length, 0);

    // Settle + allocate $50, then dispute -> won -> then refund $20 partial
    await sendWebhook({
      id: "evt_paid_50",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_paid_50",
          payment_status: "paid",
          amount_total: 5000,
          payment_intent: "pi_paid_50",
          metadata: { member_id: carol.id, conversation_id: "tg:life" },
        },
      },
    });
    const alloc = await postTool("allocate_pending_payments", {
      ctx: { channel: { conversationId: "tg:life" } },
    });
    assert.equal(alloc.status, 200);
    assert.equal((await db.getMemberById(carol.id))?.principalMicroUsdc, "50000000");

    // Dispute opened -> status disputed; dispute won -> restored to allocated
    await sendWebhook({
      id: "evt_disp_open",
      type: "charge.dispute.created",
      data: { object: { payment_intent: "pi_paid_50" } },
    });
    assert.equal((await db.getPaymentByPaymentIntentId("pi_paid_50"))?.status, "disputed");

    await sendWebhook({
      id: "evt_disp_won",
      type: "charge.dispute.closed",
      data: { object: { payment_intent: "pi_paid_50", status: "won" } },
    });
    assert.equal((await db.getPaymentByPaymentIntentId("pi_paid_50"))?.status, "allocated");

    // Partial refund of $20 on allocated $50 reduces principal from $50 -> $30
    await sendWebhook({
      id: "evt_refund_alloc",
      type: "charge.refunded",
      data: { object: { payment_intent: "pi_paid_50", amount_refunded: 2000 } },
    });
    assert.equal((await db.getMemberById(carol.id))?.principalMicroUsdc, "30000000");
  });
});

describe("NAV-delta accounting across Curve swap fees & harvest-first queries", () => {
  it("tracks exact yield across Curve swap fees and splits fairly when new members join", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-nav-acct-"));
    const dbPath = path.join(tmpDir, "db.json");
    const db = new JsonFileDatabase(dbPath);
    await db.init();
    const chain = new MockChainClient();
    chain.setSwapFeeBps(4); // 0.04% Curve swap fee on deposit
    const keiki = new RecordingKeikiService();
    const config = makeConfig(dbPath);
    const app = createApp({ config, db, chain, stripe: new MockStripeService(), keiki });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const postTool = async (name: string, body: unknown) => {
      const res = await fetch(`${baseUrl}/tools/${name}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };

    try {
      // 1. Alice deposits $100 -> Curve fee $0.04 -> NAV = 99_960_000
      const alice = await db.upsertMember({
        keikiSenderId: "alice",
        conversationId: "tg:nav",
        displayName: "Alice",
      });
      await db.createPayment({
        stripeEventId: "evt_nav_1",
        memberId: alice.id,
        conversationId: "tg:nav",
        amountCents: 10_000,
      });
      const alloc1 = await postTool("allocate_pending_payments", {
        ctx: { channel: { conversationId: "tg:nav" } },
      });
      assert.equal(alloc1.status, 200);
      assert.equal(alloc1.json.value_after_micro_usdc, "99960000");
      assert.equal(await db.getLastOnchainNav(), "99960000");
      // Alice pays the $0.04 swap cost, so her claim equals what the vault gained
      assert.equal(alloc1.json.credited_micro_usdc, "99960000");
      assert.equal(alloc1.json.swap_cost_micro_usdc, "40000");

      // 2. Yield accrues +$10 -> Bob deposits $100
      //    deposit() harvests first -> valueBefore = 109_960_000
      //    Exact pre-deposit yield = 109_960_000 - 99_960_000 = 10_000_000 ($10.00) -> 100% to Alice!
      chain.simulatePendingYield(10_000_000n);
      const bob = await db.upsertMember({
        keikiSenderId: "bob",
        conversationId: "tg:nav",
        displayName: "Bob",
      });
      await db.createPayment({
        stripeEventId: "evt_nav_2",
        memberId: bob.id,
        conversationId: "tg:nav",
        amountCents: 10_000,
      });
      const alloc2 = await postTool("allocate_pending_payments", {
        ctx: { channel: { conversationId: "tg:nav" } },
      });
      assert.equal(alloc2.status, 200);
      assert.equal(alloc2.json.pre_deposit_yield_micro_usdc, "10000000");

      const aliceAfter2 = (await db.getMemberById(alice.id))!;
      const bobAfter2 = (await db.getMemberById(bob.id))!;
      assert.equal(aliceAfter2.principalMicroUsdc, "100000000");
      assert.equal(aliceAfter2.accruedYieldMicroUsdc, "10000000");
      assert.equal(aliceAfter2.swapCostMicroUsdc, "40000"); // Alice: $109.96 net
      assert.equal(bobAfter2.principalMicroUsdc, "100000000");
      assert.equal(bobAfter2.accruedYieldMicroUsdc, "0");
      assert.equal(bobAfter2.swapCostMicroUsdc, "40000"); // Bob: $99.96 net

      // 3. Yield accrues +$21 -> harvest-first get_fund_state splits 109.96:99.96
      chain.simulatePendingYield(21_000_000n);
      const state = await postTool("get_fund_state", {
        ctx: { channel: { userId: "alice", conversationId: "tg:nav" } },
        input: { harvest: true },
      });
      assert.equal(state.status, 200);
      assert.equal(state.json.harvested_now_micro_usdc, "21000000");
      // 21_000_000 * 109.96 / 209.92 = 11_000_190 (floor) to Alice, remainder to Bob
      assert.equal(state.json.requester.accrued_yield_micro_usdc, "21000190");
      const bobState = state.json.members.find((m: any) => m.keiki_sender_id === "bob");
      assert.equal(bobState.accrued_yield_micro_usdc, "9999810");
      // Ledger and vault agree to the micro-USDC
      assert.equal(state.json.pool_total_micro_usdc, (await chain.getVaultState()).totalValueMicroUsdc);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Keiki tool request authentication", () => {
  it("enforces KEIKI_WEBHOOK_SECRET via shared secret or HMAC-SHA256 signature", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-keiki-auth-"));
    const dbPath = path.join(tmpDir, "db.json");
    const db = new JsonFileDatabase(dbPath);
    await db.init();
    const secret = "keiki_super_secret";
    const config = makeConfig(dbPath, { keikiWebhookSecret: secret });
    const app = createApp({
      config,
      db,
      chain: new MockChainClient(),
      stripe: new MockStripeService(),
      keiki: new HttpKeikiService(config),
    });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const body = JSON.stringify({ ctx: { channel: { conversationId: "tg:auth" } } });

      // Missing secret -> 401
      const noAuth = await fetch(`${baseUrl}/tools/get_fund_state`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      assert.equal(noAuth.status, 401);

      // Valid x-keiki-secret -> 200
      const headerAuth = await fetch(`${baseUrl}/tools/get_fund_state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-keiki-secret": secret },
        body,
      });
      assert.equal(headerAuth.status, 200);

      // Valid HMAC-SHA256 x-keiki-signature -> 200
      const sig = crypto.createHmac("sha256", secret).update(body).digest("hex");
      const hmacAuth = await fetch(`${baseUrl}/tools/get_fund_state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-keiki-signature": `sha256=${sig}` },
        body,
      });
      assert.equal(hmacAuth.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
