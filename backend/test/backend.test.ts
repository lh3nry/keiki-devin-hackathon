import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type Stripe from "stripe";
import { createApp } from "../src/app.js";
import { verifyKeikiEventSignature } from "../src/routes/keiki-events.js";
import crypto from "node:crypto";
import { JsonFileDatabase, type Member } from "../src/db/index.js";
import {
  centsToMicroUsdc,
  distributeHarvestYield,
  validateTargetWeights,
} from "../src/services/accounting.js";
import { MockChainClient } from "../src/services/chain.js";
import type { AppConfig } from "../src/services/config.js";
import type { KeikiService } from "../src/services/keiki.js";
import type { CheckoutSessionResult, StripeService } from "../src/services/stripe.js";

class FakeStripeService implements StripeService {
  readonly isConfigured = true;
  readonly mode = "mock" as const;
  private counter = 0;

  async ensureCustomer(member: Member): Promise<string> {
    return member.stripeCustomerId ?? `cus_fake_${member.id}`;
  }

  async createContributionCheckout(params: {
    member: Member;
    amountCents: number;
    requestId: string;
  }): Promise<CheckoutSessionResult> {
    this.counter += 1;
    const sessionId = `cs_test_${this.counter}`;
    const customerId = await this.ensureCustomer(params.member);
    return {
      sessionId,
      url: `https://checkout.stripe.com/pay/${sessionId}`,
      customerId,
    };
  }

  async createPortalSession(customerId: string): Promise<{ url: string }> {
    return { url: `https://billing.stripe.com/session/${customerId}` };
  }

  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event {
    if (signature !== "valid_sig") {
      throw new Error("Bad signature");
    }
    return JSON.parse(rawBody.toString("utf8")) as Stripe.Event;
  }
}

class FakeKeikiService implements KeikiService {
  readonly isConfigured = true;
  readonly notices: Array<{ conversationId: string; text: string; agentId?: string }> = [];

  async notifyAgent(conversationId: string, text: string, agentId?: string) {
    this.notices.push({ conversationId, text, agentId });
    return { delivered: true, status: 200 };
  }

  verifyToolRequest(): boolean {
    return true;
  }
}

function makeTestConfig(dbFilePath: string): AppConfig {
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
    keikiApiBaseUrl: "https://onkeiki.com",
    adminSenderIds: new Set(["admin_1"]),
    senderAliases: { "henry@example.com": "+15550001111" },
    keikiEventsSecret: "whsec_test",
    scenarioGroups: { agent_trip: "imsg:chat:trip" },
    chainMode: "mock",
    sepoliaRpcUrl: "http://127.0.0.1:8545",
    explorerTxBaseUrl: "https://sepolia.etherscan.io/tx/",
    proposalThresholdBps: 5100,
    proposalDeadlineHours: 24,
    maxWeightShiftBps: 5000,
  };
}

describe("JsonFileDatabase", () => {
  it("persists data atomically to disk and reloads cleanly", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-db-test-"));
    const dbPath = path.join(tmpDir, "nested", "db.json");

    try {
      const db1 = new JsonFileDatabase(dbPath);
      await db1.init();

      // Concurrent writes should serialize cleanly via the write queue
      const [alice, bob] = await Promise.all([
        db1.upsertMember({ keikiSenderId: "u_alice", conversationId: "chat_1", displayName: "Alice" }),
        db1.upsertMember({ keikiSenderId: "u_bob", conversationId: "chat_1", displayName: "Bob" }),
      ]);
      await db1.close();

      // Reload from disk in a fresh instance
      const db2 = new JsonFileDatabase(dbPath);
      await db2.init();
      const members = await db2.listMembers("chat_1");
      assert.equal(members.length, 2);
      assert.ok(members.some((m) => m.id === alice.id && m.displayName === "Alice"));
      assert.ok(members.some((m) => m.id === bob.id && m.displayName === "Bob"));
      await db2.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Accounting rules", () => {
  it("enforces 1:1 cents to micro-USDC conversion", () => {
    assert.equal(centsToMicroUsdc(2000), 20_000_000n);
    assert.equal(centsToMicroUsdc(100), 1_000_000n);
    assert.throws(() => centsToMicroUsdc(0));
    assert.throws(() => centsToMicroUsdc(-500));
  });

  it("validates weight allowlist, sum=10000, and max shift", () => {
    const current = { USDC: 3334, USDT: 3333, USDS: 3333 };
    assert.doesNotThrow(() =>
      validateTargetWeights(current, { USDC: 2000, USDT: 3000, USDS: 5000 }, ["USDC", "USDT", "USDS"], 5000),
    );
    assert.throws(() =>
      validateTargetWeights(current, { USDC: 5000, USDT: 5000, DAI: 0 }, ["USDC", "USDT", "USDS"], 5000),
    );
    assert.throws(() =>
      validateTargetWeights(current, { USDC: 5000, USDT: 4000, USDS: 0 }, ["USDC", "USDT", "USDS"], 5000),
    );
    assert.throws(() =>
      validateTargetWeights(current, { USDC: 0, USDT: 0, USDS: 10000 }, ["USDC", "USDT", "USDS"], 5000),
    );
  });

  it("splits harvested yield pro-rata across members", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-acct-test-"));
    try {
      const db = new JsonFileDatabase(path.join(tmpDir, "db.json"));
      await db.init();
      const alice = await db.upsertMember({ keikiSenderId: "alice", conversationId: "g1" });
      const bob = await db.upsertMember({ keikiSenderId: "bob", conversationId: "g1" });
      await db.updateMember(alice.id, { principalMicroUsdc: "75000000" }); // $75
      await db.updateMember(bob.id, { principalMicroUsdc: "25000000" }); // $25

      await distributeHarvestYield(db, 100_000_000n, 104_000_000n, "0xharv", "g1");

      const aliceAfter = await db.getMemberById(alice.id);
      const bobAfter = await db.getMemberById(bob.id);
      assert.equal(aliceAfter?.accruedYieldMicroUsdc, "3000000"); // $3
      assert.equal(bobAfter?.accruedYieldMicroUsdc, "1000000"); // $1
      await db.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("End-to-end HTTP flows", () => {
  let tmpDir: string;
  let server: http.Server;
  let baseUrl: string;
  let db: JsonFileDatabase;
  let chain: MockChainClient;
  let keiki: FakeKeikiService;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-e2e-test-"));
    const dbPath = path.join(tmpDir, "db.json");
    db = new JsonFileDatabase(dbPath);
    await db.init();
    chain = new MockChainClient();
    keiki = new FakeKeikiService();
    const stripe = new FakeStripeService();
    const config = makeTestConfig(dbPath);

    const app = createApp({ config, db, chain, stripe, keiki });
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

  async function postJson(route: string, body: unknown) {
    const res = await fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  }

  it("serves /health", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.ok, true);
    assert.equal(body.db, "json");
    assert.equal(body.chain_mode, "mock");
  });

  it("runs contribution -> webhook (idempotent) -> allocate -> propose -> vote -> execute", async () => {
    // 1. Alice creates a $60 contribution link
    const linkAlice = await postJson("/tools/create_contribution_link", {
      ctx: { channel: { userId: "alice", conversationId: "tg:group1", userName: "Alice" } },
      input: { amount_cents: 6000 },
    });
    assert.equal(linkAlice.status, 200);
    assert.equal(linkAlice.json.url, `http://localhost:3000/pay/${linkAlice.json.request_id}`);
    assert.match(linkAlice.json.delivery, /send_direct_message/);
    const redirect = await fetch(`${baseUrl}/pay/${linkAlice.json.request_id}`, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.ok(redirect.headers.get("location")?.startsWith("https://checkout.stripe.com/"));
    assert.equal((await fetch(`${baseUrl}/pay/preq_unknown`, { redirect: "manual" })).status, 404);

    // 2. Bob creates a $40 contribution link
    const linkBob = await postJson("/tools/create_contribution_link", {
      ctx: { channel: { userId: "bob", conversationId: "tg:group1", userName: "Bob" } },
      input: { amount_cents: 4000 },
    });
    assert.equal(linkBob.status, 200);

    // 3. Stripe sends checkout.session.completed for Alice (and a duplicate!)
    const aliceMember = await db.getMemberByKeikiSenderId("alice", "tg:group1");
    const bobMember = await db.getMemberByKeikiSenderId("bob", "tg:group1");
    assert.ok(aliceMember && bobMember);

    const aliceEvent = {
      id: "evt_alice_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: linkAlice.json.checkout_session_id,
          amount_total: 6000,
          payment_intent: "pi_alice_1",
          metadata: {
            member_id: aliceMember.id,
            conversation_id: "tg:group1",
            request_id: linkAlice.json.request_id,
          },
        },
      },
    };

    const wh1 = await fetch(`${baseUrl}/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": "valid_sig" },
      body: JSON.stringify(aliceEvent),
    });
    assert.equal(wh1.status, 200);

    const whDup = await fetch(`${baseUrl}/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": "valid_sig" },
      body: JSON.stringify(aliceEvent),
    });
    assert.equal(whDup.status, 200);
    assert.equal(((await whDup.json()) as any).duplicate, true);

    // Bob pays too
    const whBob = await fetch(`${baseUrl}/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": "valid_sig" },
      body: JSON.stringify({
        id: "evt_bob_1",
        type: "checkout.session.completed",
        data: {
          object: {
            id: linkBob.json.checkout_session_id,
            amount_total: 4000,
            payment_intent: "pi_bob_1",
            metadata: {
              member_id: bobMember.id,
              conversation_id: "tg:group1",
              request_id: linkBob.json.request_id,
            },
          },
        },
      }),
    });
    assert.equal(whBob.status, 200);
    assert.equal(keiki.notices.length, 2);

    // 4. List pending payments
    const pending = await postJson("/tools/list_pending_payments", {
      ctx: { channel: { conversationId: "tg:group1" } },
    });
    assert.equal(pending.status, 200);
    assert.equal(pending.json.count, 2);
    assert.equal(pending.json.total_amount_cents, 10000);

    // 5. Allocate pending payments (mints 100 mUSDC 1:1)
    const alloc = await postJson("/tools/allocate_pending_payments", {
      ctx: { channel: { conversationId: "tg:group1" } },
    });
    assert.equal(alloc.status, 200);
    assert.equal(alloc.json.allocated, true);
    assert.equal(alloc.json.minted_micro_usdc, "100000000");
    assert.equal(alloc.json.pool_total_usd, "$100.00");

    // 6. Propose reallocation
    const prop = await postJson("/tools/propose_reallocation", {
      ctx: { channel: { userId: "alice", conversationId: "tg:group1" } },
      input: {
        targets: { USDC: 2000, USDT: 3000, USDS: 5000 },
        rationale: "USDS simulated APR is 8% vs USDC 4.5%.",
      },
    });
    assert.equal(prop.status, 200);
    const proposalId = prop.json.proposal_id as string;

    // Executing before vote passes MUST fail
    const execEarly = await postJson("/tools/execute_reallocation", {
      ctx: { channel: { conversationId: "tg:group1" } },
      input: { proposal_id: proposalId },
    });
    assert.equal(execEarly.status, 409);

    // Stranger cannot vote
    const strangerVote = await postJson("/tools/record_vote", {
      ctx: { channel: { userId: "stranger", conversationId: "tg:group1" } },
      input: { proposal_id: proposalId, support: true },
    });
    assert.equal(strangerVote.status, 403);

    // Alice (60% weight >= 51% threshold) votes yes -> proposal passes
    const aliceVote = await postJson("/tools/record_vote", {
      ctx: { channel: { userId: "alice", conversationId: "tg:group1" } },
      input: { proposal_id: proposalId, support: true },
    });
    assert.equal(aliceVote.status, 200);
    assert.equal(aliceVote.json.proposal_status, "passed");
    assert.equal(aliceVote.json.tally.yes_bps, 6000);

    // Execute passed proposal
    const execOk = await postJson("/tools/execute_reallocation", {
      ctx: { channel: { conversationId: "tg:group1" } },
      input: { proposal_id: proposalId },
    });
    assert.equal(execOk.status, 200);
    assert.equal(execOk.json.status, "executed");

    // Verify vault state reflects new weights
    const vaultState = await postJson("/tools/get_vault_state", {});
    assert.equal(vaultState.status, 200);
    const usds = vaultState.json.strategies.find((s: any) => s.symbol === "USDS");
    assert.equal(usds.weight_bps, 5000);

    // Admin-only set_mock_apy check
    const nonAdminApy = await postJson("/tools/set_mock_apy", {
      ctx: { channel: { userId: "alice", conversationId: "tg:group1" } },
      input: { symbol: "USDS", apr_bps: 950 },
    });
    assert.equal(nonAdminApy.status, 403);

    const adminApy = await postJson("/tools/set_mock_apy", {
      ctx: { channel: { userId: "admin_1", conversationId: "tg:group1" } },
      input: { symbol: "USDS", apr_bps: 950 },
    });
    assert.equal(adminApy.status, 200);
    assert.equal(adminApy.json.apr_bps, 950);
  });

  it("records group membership from Keiki participant_joined events", async () => {
    const post = (event: Record<string, unknown>, secret = "whsec_test") => {
      const body = JSON.stringify(event);
      const t = Math.floor(Date.now() / 1000);
      const sig = crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
      return fetch(`${baseUrl}/keiki/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Keiki-Signature": `t=${t},v1=${sig}` },
        body,
      });
    };
    const joined = { type: "keiki.conversation.participant_joined", conversationId: "imsg:chat:evgroup", participant: "+15553334444", isSelf: false };
    assert.equal((await post(joined)).status, 200);
    assert.ok(await db.getMemberByKeikiSenderId("+15553334444", "imsg:chat:evgroup"));
    assert.equal((await post({ ...joined, participant: "+15550000000", isSelf: true })).status, 200);
    assert.equal(await db.getMemberByKeikiSenderId("+15550000000", "imsg:chat:evgroup"), null);
    assert.equal((await post({ ...joined, participant: "+15559990000" }, "forged")).status, 401);
    assert.equal(await db.getMemberByKeikiSenderId("+15559990000", "imsg:chat:evgroup"), null);
    await post({ ...joined, type: "keiki.conversation.participant_left" });
    assert.ok((await db.getMemberByKeikiSenderId("+15553334444", "imsg:chat:evgroup"))?.leftGroupAt);
  });

  it("relays a member's 1:1 message to their group and enforces relay limits", async () => {
    await db.upsertMember({ keikiSenderId: "+15550001111", conversationId: "imsg:chat:group1", displayName: "Henry" });
    const relay = (context: Record<string, unknown>, text: string) =>
      fetch(`${baseUrl}/tools/relay_to_group`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: { text }, context }),
      });
    const direct = { phone: "+15550001111" };

    // A newer 1:1 membership (e.g. from update_payment_method) must not be picked as the group
    await db.upsertMember({ keikiSenderId: "+15550001111", conversationId: "+15550001111", displayName: "Henry" });
    const before = keiki.notices.length;
    const ok = await relay(direct, "Henry asked me to pass on: I'm adding $50 next week");
    assert.equal(ok.status, 200);
    const okBody = (await ok.json()) as { outcome: string; group_conversation_id: string };
    assert.equal(okBody.group_conversation_id, "imsg:chat:group1");
    assert.deepEqual(keiki.notices.slice(before), [
      {
        conversationId: "imsg:chat:group1",
        text:
          "Relay from Henry, sent privately from their 1:1 chat; Henry is not speaking in this conversation. " +
          "Post it to the group in one short third-person message crediting Henry, and don't reply to Henry or add anything: \"I'm adding $50 next week\"",
        agentId: undefined,
      },
    ]);

    assert.equal((await relay(direct, "again")).status, 429);
    // Same member under another identity: resolved through senderAliases, so also rate-limited
    const aliased = { phone: "henry@example.com", channel: { userId: "henry@example.com", isDirect: true } };
    assert.equal((await relay(aliased, "via email")).status, 429);
    assert.equal((await relay({ phone: "+15559999999" }, "hi")).status, 403);
    assert.equal((await relay({ phone: "imsg:chat:group1", userId: "+15550001111" }, "hi")).status, 400);
    assert.equal((await relay({ phone: "imsg:chat:group2", userId: "+15552222222" }, "hi")).status, 400);
    assert.equal((await db.getMemberByKeikiSenderId("+15552222222", "imsg:chat:group2"))?.conversationId, "imsg:chat:group2");
    assert.equal((await relay({ ...direct, internal: true }, "hi")).status, 403);
    assert.equal((await relay(direct, "   ")).status, 400);
    await fetch(`${baseUrl}/tools/get_vault_state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: {}, context: { phone: "imsg:chat:group3", channel: { userId: "+15556667777", isDirect: false } } }),
    });
    assert.ok(await db.getMemberByKeikiSenderId("+15556667777", "imsg:chat:group3"));
    assert.equal((await relay(direct, "x".repeat(501))).status, 400);
    assert.equal(keiki.notices.length, before + 1);

    // A scenario agent with a configured group relays any 1:1 contact there, no membership needed
    const trip = await relay({ phone: "+15558880000", agentId: "agent_trip" }, "count me in");
    assert.equal(trip.status, 200);
    assert.deepEqual(keiki.notices.at(-1), {
      conversationId: "imsg:chat:trip",
      text:
        "Relay from a member, sent privately from their 1:1 chat; a member is not speaking in this conversation. " +
        "Post it to the group in one short third-person message crediting a member, and don't reply to a member or add anything: \"count me in\"",
      agentId: "agent_trip",
    });
    // Someone else's attribution is part of the message and is kept
    const maya = await relay({ phone: "+15558882222", agentId: "agent_trip" }, "Maya asked me to pass on: the venue moved");
    assert.equal(maya.status, 200);
    assert.ok(keiki.notices.at(-1)?.text.endsWith('"Maya asked me to pass on: the venue moved"'));
    const viaCtx = await fetch(`${baseUrl}/tools/relay_to_group`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: { text: "me too" }, ctx: { phone: "+15558881111", agentId: "agent_trip" } }),
    });
    assert.equal(viaCtx.status, 200);
    assert.equal(keiki.notices.at(-1)?.conversationId, "imsg:chat:trip");
  });
});

describe("Keiki event signatures", () => {
  it("accepts a valid Keiki-Signature and rejects stale or forged ones", () => {
    const body = Buffer.from('{"type":"keiki.conversation.participant_joined"}');
    const t = 1_800_000_000;
    const sig = crypto.createHmac("sha256", "whsec_test").update(`${t}.`).update(body).digest("hex");
    assert.equal(verifyKeikiEventSignature(`t=${t},v1=bad,v1=${sig}`, body, "whsec_test", t + 10), true);
    assert.equal(verifyKeikiEventSignature(`t=${t},v1=${sig}`, body, "whsec_test", t + 301), false);
    assert.equal(verifyKeikiEventSignature(`t=${t},v1=${sig}`, body, "other", t), false);
  });
});
