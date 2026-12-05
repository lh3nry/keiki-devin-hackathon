import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { JsonFileDatabase } from "../src/db/index.js";
import { applyExplicitHarvest, chargeRebalanceCost, creditDeposit, memberTotalMicroUsdc } from "../src/services/accounting.js";
import { ChainTxError, MockChainClient, ViemChainClient, type ChainMutationResult } from "../src/services/chain.js";
import type { AppConfig } from "../src/services/config.js";
import type { KeikiService } from "../src/services/keiki.js";
import { MockStripeService } from "../src/services/stripe.js";

const CONVERSATION = "conv_alloc";

class SilentKeiki implements KeikiService {
  readonly isConfigured = true;
  async notifyAgent() {
    return { delivered: true, status: 200 };
  }
  async startConversation() {}
  async sendMessage() {}

  verifyToolRequest(): boolean {
    return true;
  }
}

/** Mock chain whose deposit is slow and can be told to fail. */
class ControlledChain extends MockChainClient {
  depositCalls = 0;
  failWith?: Error;

  override async mintAndDeposit(amount: bigint): Promise<ChainMutationResult> {
    this.depositCalls += 1;
    await new Promise((r) => setTimeout(r, 50));
    if (this.failWith) throw this.failWith;
    return super.mintAndDeposit(amount);
  }
}

function makeConfig(dbFilePath: string): AppConfig {
  return {
    port: 0,
    nodeEnv: "test",
    publicBaseUrl: "http://localhost:3000",
    dbDriver: "json",
    dbFilePath,
    stripeMode: "mock",
    stripeSuccessUrl: "http://localhost:3000/stripe/success",
    stripeCancelUrl: "http://localhost:3000/stripe/cancel",
    minContributionCents: 100,
    maxContributionCents: 50_000,
    keikiApiBaseUrl: "https://onkeiki.com",
    adminSenderIds: new Set(),
    chainMode: "mock",
    sepoliaRpcUrl: "http://127.0.0.1:8545",
    explorerTxBaseUrl: "https://sepolia.etherscan.io/tx/",
    proposalThresholdBps: 5100,
    proposalDeadlineHours: 24,
    maxWeightShiftBps: 5000,
  };
}

describe("allocate_pending_payments safety", () => {
  let tmpDir: string;
  let server: http.Server;
  let baseUrl: string;
  let db: JsonFileDatabase;
  let chain: ControlledChain;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-alloc-"));
    const dbPath = path.join(tmpDir, "db.json");
    db = new JsonFileDatabase(dbPath);
    await db.init();
    chain = new ControlledChain();
    const app = createApp({
      config: makeConfig(dbPath),
      db,
      chain,
      stripe: new MockStripeService(),
      keiki: new SilentKeiki(),
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    chain.depositCalls = 0;
    chain.failWith = undefined;
  });

  let seq = 0;
  async function seedSettledPayment(amountCents: number) {
    seq += 1;
    const member = await db.upsertMember({ keikiSenderId: `sender_${seq}`, conversationId: CONVERSATION });
    return db.createPayment({
      stripeEventId: `evt_${seq}`,
      memberId: member.id,
      conversationId: CONVERSATION,
      amountCents,
      status: "settled",
    });
  }

  async function allocate() {
    const res = await fetch(`${baseUrl}/tools/allocate_pending_payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversation_id: CONVERSATION }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  }

  async function statusOf(id: string) {
    return (await db.getPaymentById(id))?.status;
  }

  it("deposits each payment once when two allocations race", async () => {
    const a = await seedSettledPayment(2000);
    const b = await seedSettledPayment(3000);

    const [r1, r2] = await Promise.all([allocate(), allocate()]);

    assert.equal(chain.depositCalls, 1);
    assert.deepEqual([r1.json.allocated, r2.json.allocated].sort(), [false, true]);
    assert.equal(await statusOf(a.id), "allocated");
    assert.equal(await statusOf(b.id), "allocated");
  });

  it("releases the payments when the deposit provably did not land", async () => {
    const p = await seedSettledPayment(1500);
    chain.failWith = new ChainTxError("deposit tx 0xabc reverted.", "0xabc");

    const res = await allocate();

    assert.equal(res.status, 500);
    assert.equal(await statusOf(p.id), "settled");

    chain.failWith = undefined;
    const retry = await allocate();
    assert.equal(retry.json.allocated, true);
    assert.equal(await statusOf(p.id), "allocated");
  });

  it("keeps the payments claimed when the deposit outcome is unknown", async () => {
    const p = await seedSettledPayment(1200);
    chain.failWith = new ChainTxError("deposit tx 0xdef outcome unknown: timeout", "0xdef", true);

    const res = await allocate();

    assert.equal(res.status, 502);
    assert.match(res.json.error, /0xdef/);
    assert.equal(await statusOf(p.id), "allocating");

    chain.failWith = undefined;
    const retry = await allocate();
    assert.equal(retry.json.allocated, false);
    assert.equal(chain.depositCalls, 1);
  });
});

describe("ViemChainClient receipt checks", () => {
  function clientWithReceipt(waitForTransactionReceipt: () => Promise<unknown>) {
    const client = new ViemChainClient(makeConfig("/tmp/unused.json"));
    (client as any).getPublicClient = () => ({ waitForTransactionReceipt });
    return client as any;
  }

  it("throws a certain error on a reverted receipt", async () => {
    const client = clientWithReceipt(async () => ({ status: "reverted", logs: [] }));
    await assert.rejects(client.waitForSuccess("0x01", "deposit"), (err: unknown) => {
      assert.ok(err instanceof ChainTxError);
      assert.equal(err.uncertain, false);
      return true;
    });
  });

  it("throws an uncertain error when the receipt wait fails", async () => {
    const client = clientWithReceipt(async () => {
      throw new Error("timed out");
    });
    await assert.rejects(client.waitForSuccess("0x02", "deposit"), (err: unknown) => {
      assert.ok(err instanceof ChainTxError);
      assert.equal(err.uncertain, true);
      return true;
    });
  });
});

describe("Stripe webhook error handling", () => {
  it("answers 500 instead of crashing when the duplicate check throws", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-webhook-"));
    const dbPath = path.join(tmpDir, "db.json");
    const db = new JsonFileDatabase(dbPath);
    await db.init();
    db.hasProcessedStripeEvent = async () => {
      throw new Error("db unreadable");
    };
    const app = createApp({
      config: makeConfig(dbPath),
      db,
      chain: new MockChainClient(),
      stripe: new MockStripeService(),
      keiki: new SilentKeiki(),
    });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");

    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/stripe/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=fake" },
        body: JSON.stringify({ id: "evt_x", type: "checkout.session.expired", data: { object: {} } }),
      });
      assert.equal(res.status, 500);
      assert.match(((await res.json()) as { error: string }).error, /db unreadable/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Swap cost accounting", () => {
  it("splits a batch's swap cost by amount and charges rebalance losses by balance", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-swapcost-"));
    const db = new JsonFileDatabase(path.join(tmpDir, "db.json"));
    await db.init();
    try {
      const a = await db.upsertMember({ keikiSenderId: "a", conversationId: "c" });
      const b = await db.upsertMember({ keikiSenderId: "b", conversationId: "c" });

      // $30 + $10 minted, vault gains $39.988 -> $0.012 cost split 3:1
      const res = await creditDeposit(
        db,
        [{ memberId: a.id, amountCents: 3000 }, { memberId: b.id, amountCents: 1000 }],
        1_000_000_000n,
        1_039_988_000n,
      );
      assert.equal(res.swapCostMicroUsdc, 12_000n);
      assert.equal((await db.getMemberById(a.id))!.swapCostMicroUsdc, "9000");
      assert.equal((await db.getMemberById(b.id))!.swapCostMicroUsdc, "3000");

      // Rebalance loses 0.004 -> charged 3:1 by net balance (29.991 : 9.997)
      await chargeRebalanceCost(db, 39_988_000n, 39_984_000n, "c");
      const members = await db.listMembers("c");
      const total = members.reduce((acc, m) => acc + memberTotalMicroUsdc(m), 0n);
      assert.equal(total, 39_984_000n);
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Explicit harvest after an outside harvest", () => {
  it("books yield that YieldDistributor.setApr harvested before FundVault.harvest()", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-outside-harvest-"));
    const db = new JsonFileDatabase(path.join(tmpDir, "db.json"));
    await db.init();
    try {
      const a = await db.upsertMember({ keikiSenderId: "a", conversationId: "c" });
      await db.updateMember(a.id, { principalMicroUsdc: "100000000" });
      await db.setLastOnchainNav("100000000");

      // setApr harvested $2 into the vaults directly; FundVault.harvest() then finds nothing new
      const res = await applyExplicitHarvest(db, 102_000_000n, 102_000_000n, "0xh", "c");

      assert.equal(res.yieldMicroUsdc, 2_000_000n);
      assert.equal((await db.getMemberById(a.id))!.accruedYieldMicroUsdc, "2000000");
      assert.equal(await db.getLastOnchainNav(), "102000000");
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("OpenAPI spec for Keiki import", () => {
  it("serves get_vault_state without auth, pointing at PUBLIC_BASE_URL", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-openapi-"));
    const dbPath = path.join(tmpDir, "db.json");
    const db = new JsonFileDatabase(dbPath);
    await db.init();
    const app = createApp({
      config: { ...makeConfig(dbPath), publicBaseUrl: "https://fund.example" },
      db,
      chain: new MockChainClient(),
      stripe: new MockStripeService(),
      keiki: new SilentKeiki(),
    });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/openapi.json`);
      assert.equal(res.status, 200);
      const spec = (await res.json()) as any;
      assert.equal(spec.servers[0].url, "https://fund.example");
      assert.equal(spec.paths["/tools/get_vault_state"].post.operationId, "get_vault_state");
      assert.equal(Object.keys(spec.paths).length, 10);
      assert.ok(!spec.paths["/tools/set_mock_apy"]);
      const vote = spec.paths["/tools/record_vote"].post.requestBody.content["application/json"].schema;
      assert.deepEqual(vote.required, ["proposal_id", "support", "sender_id"]);
      assert.equal(spec.components.securitySchemes.keikiSecret.name, "x-keiki-secret");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Private payment link delivery", () => {
  class NoticeKeiki implements KeikiService {
    readonly isConfigured = true;
    readonly notices: Array<{ phone: string; text: string }> = [];
    readonly direct: Array<{ phone: string; text: string }> = [];
    outcome = "ran";
    directFails = false;
    async notifyAgent(phone: string, text: string) {
      this.notices.push({ phone, text });
      return { delivered: true, status: 200, outcome: this.outcome };
    }
    async startConversation(phone: string, text: string) {
      if (this.directFails) throw new Error("409 contact_must_reply_first");
      this.direct.push({ phone, text });
    }
    async sendMessage() {}

    verifyToolRequest(): boolean {
      return true;
    }
  }

  it("never returns the url: notice first, then a direct text, otherwise asks the member to DM", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-private-link-"));
    const dbPath = path.join(tmpDir, "db.json");
    const db = new JsonFileDatabase(dbPath);
    await db.init();
    const keiki = new NoticeKeiki();
    const app = createApp({
      config: { ...makeConfig(dbPath), publicBaseUrl: "https://fund.example" },
      db,
      chain: new MockChainClient(),
      stripe: new MockStripeService(),
      keiki,
    });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as { port: number };
    const call = async (sender: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/tools/create_contribution_link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sender_id: sender, amount_cents: 5000 }),
      });
      return (await res.json()) as Record<string, any>;
    };
    try {
      const privateRes = await call("+15551234567");
      assert.equal(privateRes.sent_privately, true);
      assert.equal(privateRes.url, undefined);
      assert.equal(keiki.notices[0].phone, "+15551234567");
      assert.match(keiki.notices[0].text, new RegExp(`https://fund.example/pay/${privateRes.request_id}`));

      keiki.outcome = "unavailable";
      const direct = await call("+15557654321");
      assert.equal(direct.sent_privately, true);
      assert.equal(direct.url, undefined);
      assert.equal(keiki.direct[0].phone, "+15557654321");
      assert.match(keiki.direct[0].text, new RegExp(`https://fund.example/pay/${direct.request_id}`));

      keiki.directFails = true;
      const failed = await call("+15557654321");
      assert.equal(failed.sent_privately, false);
      assert.equal(failed.url, undefined);
      assert.match(failed.message, /direct message/);

      const byName = await call("Alice");
      assert.equal(byName.sent_privately, false);
      assert.equal(byName.url, undefined);
      assert.equal(keiki.notices.length, 3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Auto-allocation after a Stripe payment", () => {
  class RecordingKeiki implements KeikiService {
    readonly isConfigured = true;
    readonly notices: Array<{ phone: string; text: string }> = [];
    readonly messages: Array<{ conversationId: string; text: string }> = [];
    async notifyAgent(phone: string, text: string) {
      this.notices.push({ phone, text });
      return { delivered: true, status: 200, outcome: "ran" };
    }
    async startConversation() {}
    async sendMessage(conversationId: string, text: string) {
      this.messages.push({ conversationId, text });
    }
    verifyToolRequest(): boolean {
      return true;
    }
  }

  it("invests the payment, tells the payer privately and posts a group recap", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-auto-alloc-"));
    const dbPath = path.join(tmpDir, "db.json");
    const db = new JsonFileDatabase(dbPath);
    await db.init();
    const keiki = new RecordingKeiki();
    const app = createApp({
      config: { ...makeConfig(dbPath), autoAllocate: true, keikiGroupConversationId: "conv_group" },
      db,
      chain: new MockChainClient(),
      stripe: new MockStripeService(),
      keiki,
    });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as { port: number };
    try {
      const member = await db.upsertMember({ keikiSenderId: "+15551234567", conversationId: "default" });
      const res = await fetch(`http://127.0.0.1:${port}/stripe/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=mock" },
        body: JSON.stringify({
          id: "evt_auto_1",
          type: "checkout.session.completed",
          data: {
            object: {
              id: "cs_auto_1",
              amount_total: 5000,
              payment_status: "paid",
              payment_intent: "pi_auto_1",
              metadata: { member_id: member.id, conversation_id: "default" },
            },
          },
        }),
      });
      assert.equal(res.status, 200);

      for (let i = 0; i < 50 && keiki.messages.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

      const payments = await db.listPayments("default");
      assert.equal(payments[0].status, "allocated");
      assert.equal(keiki.notices[0].phone, "+15551234567");
      assert.match(keiki.notices[0].text, /\$50\.00 .*invested/);
      assert.equal(keiki.messages[0].conversationId, "conv_group");
      assert.match(keiki.messages[0].text, /…4567 added \$50\.00 to the fund\. Pool is now \$50\.00 across 1 member, invested USDC/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Group recap delivery", () => {
  it("falls back to a notice to the group when the messaging API rejects the target", async () => {
    const { postToGroup } = await import("../src/routes/stripe-webhook.js");
    const notices: Array<{ to: string; text: string }> = [];
    const keiki: KeikiService = {
      isConfigured: true,
      async notifyAgent(to: string, text: string) {
        notices.push({ to, text });
        return { delivered: true, status: 200, outcome: "ran" };
      },
      async startConversation() {},
      async sendMessage() {
        throw new Error('Keiki message failed (400): {"code":"invalid_target"}');
      },
      verifyToolRequest: () => true,
    };
    await postToGroup(keiki, "imsg:chat:chat_1", "…6400 added $20.00 to the fund.", "alloc-1");
    assert.equal(notices[0].to, "imsg:chat:chat_1");
    assert.match(notices[0].text, /word for word: "…6400 added \$20\.00 to the fund\."/);
  });
});
