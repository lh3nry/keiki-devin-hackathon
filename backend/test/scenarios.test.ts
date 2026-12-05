import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { JsonFileDatabase } from "../src/db/index.js";
import { MockChainClient } from "../src/services/chain.js";
import type { AppConfig } from "../src/services/config.js";
import { HttpKeikiService, type KeikiService } from "../src/services/keiki.js";
import { MockStripeService } from "../src/services/stripe.js";

class RecordingKeikiService implements KeikiService {
  readonly isConfigured = true;
  readonly notices: Array<{ conversationId: string; text: string; agentId?: string }> = [];
  private readonly verifier: HttpKeikiService;

  constructor(config: AppConfig) {
    this.verifier = new HttpKeikiService(config);
  }

  async notifyAgent(conversationId: string, text: string, agentId?: string) {
    this.notices.push({ conversationId, text, agentId });
    return { delivered: true, status: 200, agentId };
  }

  verifyToolRequest(req: Parameters<KeikiService["verifyToolRequest"]>[0]): boolean {
    return this.verifier.verifyToolRequest(req);
  }
}

function makeConfig(
  dbFilePath: string,
  overrides: Partial<AppConfig> = {},
): AppConfig {
  return {
    port: 0,
    nodeEnv: "test",
    publicBaseUrl: "http://localhost:3000",
    dbDriver: "json",
    dbFilePath,
    stripeMode: "mock",
    stripeSuccessUrl: "https://example.com/success",
    stripeCancelUrl: "https://example.com/cancel",
    minContributionCents: 100,
    maxContributionCents: 1_000_000,
    keikiApiBaseUrl: "https://api.onkeiki.com",
    keikiAgentId: "agent-default-fund",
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

async function startServer(app: ReturnType<typeof createApp>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

describe("Multi-scenario payment integration (Fund, Trip, Secret Santa)", () => {
  let tmpDir: string;
  let db: JsonFileDatabase;
  let chain: MockChainClient;
  let stripe: MockStripeService;
  let keiki: RecordingKeikiService;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "keiki-scenarios-"));
    const dbPath = path.join(tmpDir, "db.json");
    const config = makeConfig(dbPath);
    db = new JsonFileDatabase(dbPath);
    await db.init();
    chain = new MockChainClient();
    stripe = new MockStripeService();
    keiki = new RecordingKeikiService(config);
    const app = createApp({ config, db, chain, stripe, keiki });
    const started = await startServer(app);
    server = started.server;
    baseUrl = started.baseUrl;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function postJson(
    route: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) {
    const res = await fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  }

  it("runs Group Fund send_payout preview -> confirmed FundVault.withdraw", async () => {
    const conv = "chat-fund-payout";

    // Contribute $50 and allocate into FundVault
    const link = await postJson("/tools/create_contribution_link", {
      sender_id: "alice",
      conversation_id: conv,
      display_name: "Alice",
      agent_id: "58766042-29ce-4c59-90fd-110eca697036",
      amount_cents: 5000,
    });
    assert.equal(link.status, 200);

    const wh = await postJson(
      "/stripe/webhook",
      {
        id: "evt_fund_payout_1",
        type: "checkout.session.completed",
        data: {
          object: {
            id: link.json.checkout_session_id,
            amount_total: 5000,
            payment_status: "paid",
            metadata: {
              request_id: link.json.request_id,
              conversation_id: conv,
              agent_id: "58766042-29ce-4c59-90fd-110eca697036",
              pool: "fund",
            },
          },
        },
      },
      { "stripe-signature": "mock" },
    );
    assert.equal(wh.status, 200);
    assert.equal(keiki.notices.at(-1)?.agentId, "58766042-29ce-4c59-90fd-110eca697036");

    const alloc = await postJson("/tools/allocate_pending_payments", { conversation_id: conv });
    assert.equal(alloc.status, 200);
    assert.equal(alloc.json.allocated, true);

    // Preview $35 payout to Sam
    const preview = await postJson("/tools/send_payout", {
      conversation_id: conv,
      person: "Sam",
      amount_cents: 3500,
      confirmed: false,
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.status, "confirmation_required");

    // Confirm $35 payout -> withdraws onchain and reduces pool to $15
    const payout = await postJson("/tools/send_payout", {
      conversation_id: conv,
      person: "Sam",
      amount_cents: 3500,
      confirmed: true,
    });
    assert.equal(payout.status, 200);
    assert.equal(payout.json.status, "recorded");
    assert.equal(payout.json.remaining_pool_usd, "$15.00");
    assert.ok(typeof payout.json.tx_hash === "string");

    // Exceeding remaining balance is rejected
    const tooMuch = await postJson("/tools/send_payout", {
      conversation_id: conv,
      person: "Sam",
      amount_cents: 2000,
      confirmed: true,
    });
    assert.equal(tooMuch.status, 400);
  });

  it("runs Group Trip split_expense + Stripe request_payment and routes notice to Trip agent", async () => {
    const conv = "chat-trip-1";
    const tripAgentId = "21f70e06-a25a-4210-a3af-83d796007c56";

    const grp = await postJson("/tools/get_group", {
      conversation_id: conv,
      name: "Tahoe Trip",
      members: ["Alice", "Bob", "Cara"],
    });
    assert.equal(grp.status, 200);
    assert.deepEqual(grp.json.members, ["Alice", "Bob", "Cara"]);

    // $100.00 split 3 ways -> 3334, 3333, 3333 cents
    const split = await postJson("/tools/split_expense", {
      conversation_id: conv,
      description: "Cabin dinner",
      paidBy: "Alice",
      amountCents: 10000,
      participants: ["Alice", "Bob", "Cara"],
    });
    assert.equal(split.status, 200);
    const shares = split.json.shares as Array<{ person: string; amount_cents: number }>;
    assert.deepEqual(
      shares.map((s) => s.amount_cents),
      [3334, 3333, 3333],
    );

    // Preview reimbursement request
    const preview = await postJson("/tools/request_payment", {
      conversation_id: conv,
      agent_id: tripAgentId,
      person: "Bob",
      amountCents: 3333,
      pool: "trip",
      confirmed: false,
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.status, "confirmation_required");

    // Confirmed reimbursement creates a real Stripe Checkout session
    const reqPay = await postJson("/tools/request_payment", {
      conversation_id: conv,
      agent_id: tripAgentId,
      person: "Bob",
      amountCents: 3333,
      pool: "trip",
      confirmed: true,
    });
    assert.equal(reqPay.status, 200);
    assert.equal(reqPay.json.status, "checkout_created");
    assert.ok(String(reqPay.json.url).startsWith("https://checkout.stripe.com/"));

    // Stripe settles -> notifies Group Trip agent specifically, NOT allocated into FundVault
    const wh = await postJson(
      "/stripe/webhook",
      {
        id: "evt_trip_1",
        type: "checkout.session.completed",
        data: {
          object: {
            id: reqPay.json.checkout_session_id,
            amount_total: 3333,
            payment_status: "paid",
            metadata: {
              request_id: reqPay.json.request_id,
              conversation_id: conv,
              agent_id: tripAgentId,
              pool: "trip",
              person: "Bob",
            },
          },
        },
      },
      { "stripe-signature": "mock" },
    );
    assert.equal(wh.status, 200);
    const lastNotice = keiki.notices.at(-1);
    assert.equal(lastNotice?.agentId, tripAgentId);
    assert.match(lastNotice?.text ?? "", /Trip reimbursement settled/);

    // Group Fund pending list must ignore trip reimbursements
    const pending = await postJson("/tools/list_pending_payments", { conversation_id: conv });
    assert.equal(pending.status, 200);
    assert.equal(pending.json.count, 0);
  });

  it("runs Secret Santa draw -> Stripe pool collection -> purchase_gift with budget enforcement", async () => {
    const conv = "chat-santa-1";
    const santaAgentId = "1a3c42e3-0600-4d56-9ba4-6c0528b42538";

    await postJson("/tools/get_group", {
      conversation_id: conv,
      name: "Holiday Exchange",
      members: ["Alex", "Jordan", "Sam"],
    });

    // Draw never exposes pairings
    const draw = await postJson("/tools/draw_secret_santa", {
      conversation_id: conv,
      budgetCents: 2500,
    });
    assert.equal(draw.status, 200);
    assert.equal(draw.json.budget_cents, 2500);
    assert.equal(draw.json.participant_count, 3);
    assert.equal("assignments" in draw.json, false);

    // Collect $25 into Santa pool via Stripe Checkout
    const reqPay = await postJson("/tools/request_payment", {
      conversation_id: conv,
      agent_id: santaAgentId,
      person: "Alex",
      amountCents: 2500,
      pool: "santa",
      collect: true,
      confirmed: true,
    });
    assert.equal(reqPay.status, 200);
    assert.equal(reqPay.json.status, "checkout_created");

    // Stripe webhook settles -> credits Santa pool and notifies Secret Santa agent
    const wh = await postJson(
      "/stripe/webhook",
      {
        id: "evt_santa_1",
        type: "checkout.session.completed",
        data: {
          object: {
            id: reqPay.json.checkout_session_id,
            amount_total: 2500,
            payment_status: "paid",
            metadata: {
              request_id: reqPay.json.request_id,
              conversation_id: conv,
              agent_id: santaAgentId,
              pool: "santa",
              person: "Alex",
              collect: "true",
            },
          },
        },
      },
      { "stripe-signature": "mock" },
    );
    assert.equal(wh.status, 200);
    const lastNotice = keiki.notices.at(-1);
    assert.equal(lastNotice?.agentId, santaAgentId);
    assert.match(lastNotice?.text ?? "", /Credited Secret Santa pool/);

    const bal = await postJson("/tools/get_balances", { conversation_id: conv });
    assert.equal(bal.status, 200);
    assert.equal(bal.json.santa_pool_cents, 2500);

    // Preview gift purchase
    const giftPreview = await postJson("/tools/purchase_gift", {
      conversation_id: conv,
      person: "Jordan",
      item: "Coffee sampler",
      amountCents: 2000,
      confirmed: false,
    });
    assert.equal(giftPreview.status, 200);
    assert.equal(giftPreview.json.status, "confirmation_required");

    // Confirmed gift purchase debits Santa pool
    const giftBought = await postJson("/tools/purchase_gift", {
      conversation_id: conv,
      person: "Jordan",
      item: "Coffee sampler",
      amountCents: 2000,
      confirmed: true,
    });
    assert.equal(giftBought.status, 200);
    assert.equal(giftBought.json.status, "recorded");
    assert.equal(giftBought.json.santa_pool_cents, 500);

    // Exceeding per-recipient budget is blocked
    const overBudget = await postJson("/tools/purchase_gift", {
      conversation_id: conv,
      person: "Jordan",
      item: "Extra mug",
      amountCents: 600,
      confirmed: true,
    });
    assert.equal(overBudget.status, 400);
  });

  it("verifies Keiki timestamped HMAC (x-keiki-timestamp + x-keiki-signature) and x-orchid-api-key", async () => {
    const authTmp = await fs.mkdtemp(path.join(os.tmpdir(), "keiki-auth-ts-"));
    const dbPath = path.join(authTmp, "db.json");
    const secret = "whsec_keiki_timestamp_test";
    const apiKey = "orchid_live_key_123";
    const config = makeConfig(dbPath, {
      keikiWebhookSecret: secret,
      keikiApiKey: apiKey,
    });
    const authDb = new JsonFileDatabase(dbPath);
    await authDb.init();
    const authApp = createApp({
      config,
      db: authDb,
      chain: new MockChainClient(),
      stripe: new MockStripeService(),
      keiki: new HttpKeikiService(config),
    });
    const started = await startServer(authApp);

    try {
      const payload = JSON.stringify({ conversation_id: "auth-conv" });
      const nowSec = String(Math.floor(Date.now() / 1000));
      const validSig = crypto
        .createHmac("sha256", secret)
        .update(`${nowSec}.${payload}`)
        .digest("hex");

      // Valid timestamped HMAC passes
      const okTs = await fetch(`${started.baseUrl}/tools/get_group`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-keiki-timestamp": nowSec,
          "x-keiki-signature": `sha256=${validSig}`,
        },
        body: payload,
      });
      assert.equal(okTs.status, 200);

      // Stale timestamp (> 300s old) is rejected even with matching HMAC
      const staleSec = String(Math.floor(Date.now() / 1000) - 600);
      const staleSig = crypto
        .createHmac("sha256", secret)
        .update(`${staleSec}.${payload}`)
        .digest("hex");
      const badTs = await fetch(`${started.baseUrl}/tools/get_group`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-keiki-timestamp": staleSec,
          "x-keiki-signature": `sha256=${staleSig}`,
        },
        body: payload,
      });
      assert.equal(badTs.status, 401);

      // Valid x-orchid-api-key passes
      const okKey = await fetch(`${started.baseUrl}/tools/get_group`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-orchid-api-key": apiKey,
        },
        body: payload,
      });
      assert.equal(okKey.status, 200);
    } finally {
      await new Promise<void>((resolve, reject) =>
        started.server.close((err) => (err ? reject(err) : resolve())),
      );
      await authDb.close();
      await fs.rm(authTmp, { recursive: true, force: true });
    }
  });

  it("fails closed without KEIKI_WEBHOOK_SECRET in production or live chain mode", async () => {
    const prodTmp = await fs.mkdtemp(path.join(os.tmpdir(), "keiki-auth-prod-"));
    const dbPath = path.join(prodTmp, "db.json");
    const config = makeConfig(dbPath, {
      nodeEnv: "production",
      chainMode: "live",
      keikiWebhookSecret: undefined,
      keikiApiKey: undefined,
    });
    const prodDb = new JsonFileDatabase(dbPath);
    await prodDb.init();
    const prodApp = createApp({
      config,
      db: prodDb,
      chain: new MockChainClient(),
      stripe: new MockStripeService(),
      keiki: new HttpKeikiService(config),
    });
    const started = await startServer(prodApp);

    try {
      const res = await fetch(`${started.baseUrl}/tools/send_payout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversation_id: "c", person: "Alice", amount_cents: 100 }),
      });
      assert.equal(res.status, 401);
    } finally {
      await new Promise<void>((resolve, reject) =>
        started.server.close((err) => (err ? reject(err) : resolve())),
      );
      await prodDb.close();
      await fs.rm(prodTmp, { recursive: true, force: true });
    }
  });

  it("credits the target payer on fund request_payment, debits refunded Santa pool, and serializes concurrent payouts", async () => {
    // 1. Alice requests a fund payment from Bob: rejected without payer_sender_id, succeeds with it -> Bob gets principal
    const fundConv = "chat-fund-payer-1";
    const missingSender = await postJson("/tools/request_payment", {
      conversation_id: fundConv,
      sender_id: "alice-sender",
      sender_name: "Alice",
      person: "Bob",
      amountCents: 5000,
      pool: "fund",
      confirmed: true,
    });
    assert.equal(missingSender.status, 400);

    const reqPay = await postJson("/tools/request_payment", {
      conversation_id: fundConv,
      sender_id: "alice-sender",
      sender_name: "Alice",
      person: "Bob",
      payer_sender_id: "bob-sender",
      amountCents: 5000,
      pool: "fund",
      confirmed: true,
    });
    assert.equal(reqPay.status, 200);

    await postJson(
      "/stripe/webhook",
      {
        id: "evt_bob_fund_1",
        type: "checkout.session.completed",
        data: {
          object: {
            id: reqPay.json.checkout_session_id,
            amount_total: 5000,
            payment_status: "paid",
            payment_intent: "pi_bob_fund_1",
            metadata: {
              request_id: reqPay.json.request_id,
              conversation_id: fundConv,
              pool: "fund",
              person: "Bob",
            },
          },
        },
      },
      { "stripe-signature": "mock" },
    );

    const alloc = await postJson("/tools/allocate_pending_payments", { conversation_id: fundConv });
    assert.equal(alloc.status, 200);

    const state = await postJson("/tools/get_fund_state", { conversation_id: fundConv });
    const members = state.json.members as Array<{ display_name?: string; principal_micro_usdc: string }>;
    assert.equal(members.length, 1);
    assert.equal(members[0]?.display_name, "Bob");
    assert.equal(members[0]?.principal_micro_usdc, "50000000");

    // 2. Two overlapping $40 payouts against $50 balance -> one succeeds, one fails with 400
    const [p1, p2] = await Promise.all([
      postJson("/tools/send_payout", {
        conversation_id: fundConv,
        person: "Bob",
        amount_cents: 4000,
        confirmed: true,
      }),
      postJson("/tools/send_payout", {
        conversation_id: fundConv,
        person: "Bob",
        amount_cents: 4000,
        confirmed: true,
      }),
    ]);
    const statuses = [p1.status, p2.status].sort();
    assert.deepEqual(statuses, [200, 400]);

    // 3. Refunding a Santa collection debits santaPoolCents so gifts cannot spend refunded money
    const santaConv = "chat-santa-refund-1";
    await postJson("/tools/get_group", {
      conversation_id: santaConv,
      name: "Refund Santa",
      members: ["Alex", "Jordan", "Sam"],
    });
    await postJson("/tools/draw_secret_santa", { conversation_id: santaConv, budgetCents: 3000 });
    const santaReq = await postJson("/tools/request_payment", {
      conversation_id: santaConv,
      person: "Alex",
      amountCents: 2500,
      pool: "santa",
      collect: true,
      confirmed: true,
    });
    await postJson(
      "/stripe/webhook",
      {
        id: "evt_santa_paid_ref",
        type: "checkout.session.completed",
        data: {
          object: {
            id: santaReq.json.checkout_session_id,
            amount_total: 2500,
            payment_status: "paid",
            payment_intent: "pi_santa_ref_1",
            metadata: {
              request_id: santaReq.json.request_id,
              conversation_id: santaConv,
              pool: "santa",
              person: "Alex",
              collect: "true",
            },
          },
        },
      },
      { "stripe-signature": "mock" },
    );

    const refWh = await postJson(
      "/stripe/webhook",
      {
        id: "evt_santa_refunded_1",
        type: "charge.refunded",
        data: {
          object: {
            id: "ch_santa_ref_1",
            payment_intent: "pi_santa_ref_1",
            amount_refunded: 2500,
          },
        },
      },
      { "stripe-signature": "mock" },
    );
    assert.equal(refWh.status, 200);

    const giftAttempt = await postJson("/tools/purchase_gift", {
      conversation_id: santaConv,
      person: "Jordan",
      item: "Mug",
      amountCents: 1000,
      confirmed: true,
    });
    assert.equal(giftAttempt.status, 400);
  });
});
