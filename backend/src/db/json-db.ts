import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "./interface.js";
import type {
  Allocation,
  CreateAllocationInput,
  CreateHarvestInput,
  CreatePaymentInput,
  CreatePaymentRequestInput,
  CreateProposalInput,
  HarvestRecord,
  Member,
  Payment,
  PaymentRequest,
  PaymentRequestStatus,
  PaymentStatus,
  ProcessedStripeEvent,
  Proposal,
  ScenarioState,
  UpsertMemberInput,
  Vote,
} from "./types.js";

interface JsonStoreData {
  version: 1;
  lastOnchainNavMicroUsdc: string | null;
  members: Member[];
  paymentRequests: PaymentRequest[];
  payments: Payment[];
  allocations: Allocation[];
  proposals: Proposal[];
  votes: Vote[];
  harvests: HarvestRecord[];
  processedStripeEvents: ProcessedStripeEvent[];
  scenarioStates: Record<string, ScenarioState>;
}

function emptyStore(): JsonStoreData {
  return {
    version: 1,
    lastOnchainNavMicroUsdc: null,
    members: [],
    paymentRequests: [],
    payments: [],
    allocations: [],
    proposals: [],
    votes: [],
    harvests: [],
    processedStripeEvents: [],
    scenarioStates: {},
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/**
 * Zero-dependency, file-backed JSON implementation of `Database`.
 * Uses an in-process write queue and atomic temp-file rename to prevent corruption.
 */
export class JsonFileDatabase implements Database {
  readonly driver = "json";
  private readonly filePath: string;
  private data: JsonStoreData = emptyStore();
  private initialized = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<JsonStoreData>;
      this.data = {
        ...emptyStore(),
        ...parsed,
        version: 1,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.data = emptyStore();
        await this.persistAtomic();
      } else {
        throw err;
      }
    }
    this.initialized = true;
  }

  async close(): Promise<void> {
    await this.writeQueue;
  }

  private enqueueWrite<T>(fn: () => T): Promise<T> {
    const run = this.writeQueue.then(async () => {
      if (!this.initialized) await this.init();
      const result = fn();
      await this.persistAtomic();
      return result;
    });
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persistAtomic(): Promise<void> {
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const serialized = JSON.stringify(this.data, null, 2) + "\n";
    await fs.writeFile(tmpPath, serialized, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }

  private async ensureInit(): Promise<void> {
    if (!this.initialized) await this.init();
  }

  // ------------------------------------------------------------------ Members

  async getMemberById(id: string): Promise<Member | null> {
    await this.ensureInit();
    const found = this.data.members.find((m) => m.id === id);
    return found ? structuredClone(found) : null;
  }

  async getMemberByKeikiSenderId(
    keikiSenderId: string,
    conversationId?: string,
  ): Promise<Member | null> {
    await this.ensureInit();
    const found = this.data.members.find(
      (m) =>
        m.keikiSenderId === keikiSenderId &&
        (conversationId === undefined || m.conversationId === conversationId),
    );
    return found ? structuredClone(found) : null;
  }

  async upsertMember(input: UpsertMemberInput): Promise<Member> {
    return this.enqueueWrite(() => {
      const existing = this.data.members.find(
        (m) =>
          m.keikiSenderId === input.keikiSenderId &&
          m.conversationId === input.conversationId,
      );
      const now = nowIso();
      if (existing) {
        if (input.displayName !== undefined) existing.displayName = input.displayName;
        if (input.stripeCustomerId !== undefined) {
          existing.stripeCustomerId = input.stripeCustomerId;
        }
        existing.updatedAt = now;
        return structuredClone(existing);
      }
      const member: Member = {
        id: makeId("mem"),
        keikiSenderId: input.keikiSenderId,
        conversationId: input.conversationId,
        displayName: input.displayName,
        stripeCustomerId: input.stripeCustomerId,
        principalMicroUsdc: "0",
        accruedYieldMicroUsdc: "0",
        createdAt: now,
        updatedAt: now,
      };
      this.data.members.push(member);
      return structuredClone(member);
    });
  }

  async updateMember(
    id: string,
    patch: Partial<
      Pick<Member, "displayName" | "stripeCustomerId" | "principalMicroUsdc" | "accruedYieldMicroUsdc">
    >,
  ): Promise<Member> {
    return this.enqueueWrite(() => {
      const member = this.data.members.find((m) => m.id === id);
      if (!member) throw new Error(`Member not found: ${id}`);
      Object.assign(member, patch, { updatedAt: nowIso() });
      return structuredClone(member);
    });
  }

  async listMembers(conversationId?: string): Promise<Member[]> {
    await this.ensureInit();
    const list =
      conversationId === undefined
        ? this.data.members
        : this.data.members.filter((m) => m.conversationId === conversationId);
    return structuredClone(list);
  }

  // --------------------------------------------------------- Payment requests

  async createPaymentRequest(input: CreatePaymentRequestInput): Promise<PaymentRequest> {
    return this.enqueueWrite(() => {
      const now = nowIso();
      const record: PaymentRequest = {
        id: input.id ?? makeId("preq"),
        memberId: input.memberId,
        conversationId: input.conversationId,
        agentId: input.agentId,
        pool: input.pool,
        person: input.person,
        collect: input.collect,
        amountCents: input.amountCents,
        stripeCheckoutSessionId: input.stripeCheckoutSessionId,
        checkoutUrl: input.checkoutUrl,
        status: input.status ?? "pending",
        createdAt: now,
        updatedAt: now,
      };
      this.data.paymentRequests.push(record);
      return structuredClone(record);
    });
  }

  async getPaymentRequestById(id: string): Promise<PaymentRequest | null> {
    await this.ensureInit();
    const found = this.data.paymentRequests.find((r) => r.id === id);
    return found ? structuredClone(found) : null;
  }

  async getPaymentRequestByCheckoutId(checkoutSessionId: string): Promise<PaymentRequest | null> {
    await this.ensureInit();
    const found = this.data.paymentRequests.find(
      (r) => r.stripeCheckoutSessionId === checkoutSessionId,
    );
    return found ? structuredClone(found) : null;
  }

  async updatePaymentRequestStatus(
    id: string,
    status: PaymentRequestStatus,
  ): Promise<PaymentRequest> {
    return this.enqueueWrite(() => {
      const req = this.data.paymentRequests.find((r) => r.id === id);
      if (!req) throw new Error(`PaymentRequest not found: ${id}`);
      req.status = status;
      req.updatedAt = nowIso();
      return structuredClone(req);
    });
  }

  async listPaymentRequests(conversationId?: string): Promise<PaymentRequest[]> {
    await this.ensureInit();
    const list =
      conversationId === undefined
        ? this.data.paymentRequests
        : this.data.paymentRequests.filter((r) => r.conversationId === conversationId);
    return structuredClone(list);
  }

  // ----------------------------------------------------------------- Payments

  async createPayment(input: CreatePaymentInput): Promise<Payment> {
    return this.enqueueWrite(() => {
      const existing = this.data.payments.find((p) => p.stripeEventId === input.stripeEventId);
      if (existing) return structuredClone(existing);
      const now = nowIso();
      const record: Payment = {
        id: input.id ?? makeId("pay"),
        stripeEventId: input.stripeEventId,
        stripeCheckoutSessionId: input.stripeCheckoutSessionId,
        stripePaymentIntentId: input.stripePaymentIntentId,
        paymentRequestId: input.paymentRequestId,
        memberId: input.memberId,
        conversationId: input.conversationId,
        agentId: input.agentId,
        pool: input.pool,
        person: input.person,
        collect: input.collect,
        amountCents: input.amountCents,
        status: input.status ?? "settled",
        createdAt: now,
        updatedAt: now,
      };
      this.data.payments.push(record);
      return structuredClone(record);
    });
  }

  async getPaymentById(id: string): Promise<Payment | null> {
    await this.ensureInit();
    const found = this.data.payments.find((p) => p.id === id);
    return found ? structuredClone(found) : null;
  }

  async getPaymentByStripeEventId(stripeEventId: string): Promise<Payment | null> {
    await this.ensureInit();
    const found = this.data.payments.find((p) => p.stripeEventId === stripeEventId);
    return found ? structuredClone(found) : null;
  }

  async getPaymentByPaymentIntentId(paymentIntentId: string): Promise<Payment | null> {
    await this.ensureInit();
    const found = this.data.payments.find((p) => p.stripePaymentIntentId === paymentIntentId);
    return found ? structuredClone(found) : null;
  }

  async listPendingPayments(conversationId?: string): Promise<Payment[]> {
    await this.ensureInit();
    const list = this.data.payments.filter(
      (p) =>
        p.status === "settled" &&
        (conversationId === undefined || p.conversationId === conversationId),
    );
    return structuredClone(list);
  }

  async listPayments(conversationId?: string): Promise<Payment[]> {
    await this.ensureInit();
    const list =
      conversationId === undefined
        ? this.data.payments
        : this.data.payments.filter((p) => p.conversationId === conversationId);
    return structuredClone(list);
  }

  async claimPendingPayments(conversationId?: string): Promise<Payment[]> {
    return this.enqueueWrite(() => this.transitionPayments(
      (p) =>
        p.status === "settled" &&
        (!p.pool || p.pool === "fund") &&
        (conversationId === undefined || p.conversationId === conversationId),
      "allocating",
    ));
  }

  async releaseClaimedPayments(paymentIds: string[]): Promise<Payment[]> {
    const idSet = new Set(paymentIds);
    return this.enqueueWrite(() => this.transitionPayments(
      (p) => idSet.has(p.id) && p.status === "allocating",
      "settled",
    ));
  }

  private transitionPayments(match: (p: Payment) => boolean, status: PaymentStatus): Payment[] {
    const now = nowIso();
    const updated: Payment[] = [];
    for (const payment of this.data.payments) {
      if (!match(payment)) continue;
      payment.status = status;
      payment.updatedAt = now;
      updated.push(structuredClone(payment));
    }
    return updated;
  }

  async markPaymentsAllocated(paymentIds: string[], allocationId: string): Promise<Payment[]> {
    return this.enqueueWrite(() => {
      const idSet = new Set(paymentIds);
      const now = nowIso();
      const updated: Payment[] = [];
      for (const payment of this.data.payments) {
        if (idSet.has(payment.id)) {
          payment.status = "allocated";
          payment.allocationId = allocationId;
          payment.updatedAt = now;
          updated.push(structuredClone(payment));
        }
      }
      return updated;
    });
  }

  async updatePaymentStatus(id: string, status: PaymentStatus): Promise<Payment> {
    return this.enqueueWrite(() => {
      const payment = this.data.payments.find((p) => p.id === id);
      if (!payment) throw new Error(`Payment not found: ${id}`);
      payment.status = status;
      payment.updatedAt = nowIso();
      return structuredClone(payment);
    });
  }

  // -------------------------------------------------------------- Allocations

  async createAllocation(input: CreateAllocationInput): Promise<Allocation> {
    return this.enqueueWrite(() => {
      const record: Allocation = {
        id: input.id ?? makeId("alloc"),
        conversationId: input.conversationId,
        paymentIds: [...input.paymentIds],
        totalAmountCents: input.totalAmountCents,
        mintedMicroUsdc: input.mintedMicroUsdc,
        txHash: input.txHash,
        valueBeforeMicroUsdc: input.valueBeforeMicroUsdc,
        valueAfterMicroUsdc: input.valueAfterMicroUsdc,
        createdAt: nowIso(),
      };
      this.data.allocations.push(record);
      return structuredClone(record);
    });
  }

  async listAllocations(conversationId?: string): Promise<Allocation[]> {
    await this.ensureInit();
    const list =
      conversationId === undefined
        ? this.data.allocations
        : this.data.allocations.filter((a) => a.conversationId === conversationId);
    return structuredClone(list);
  }

  // -------------------------------------------------------- Proposals & Votes

  async createProposal(input: CreateProposalInput): Promise<Proposal> {
    return this.enqueueWrite(() => {
      const now = nowIso();
      const record: Proposal = {
        id: input.id ?? makeId("prop"),
        conversationId: input.conversationId,
        proposerMemberId: input.proposerMemberId,
        targetWeightsBps: { ...input.targetWeightsBps },
        rationale: input.rationale,
        status: "open",
        thresholdBps: input.thresholdBps,
        deadlineAt: input.deadlineAt,
        createdAt: now,
        updatedAt: now,
      };
      this.data.proposals.push(record);
      return structuredClone(record);
    });
  }

  async getProposalById(id: string): Promise<Proposal | null> {
    await this.ensureInit();
    const found = this.data.proposals.find((p) => p.id === id);
    return found ? structuredClone(found) : null;
  }

  async getOpenProposal(conversationId: string): Promise<Proposal | null> {
    await this.ensureInit();
    const found = this.data.proposals.find(
      (p) => p.conversationId === conversationId && p.status === "open",
    );
    return found ? structuredClone(found) : null;
  }

  async listProposals(conversationId?: string): Promise<Proposal[]> {
    await this.ensureInit();
    const list =
      conversationId === undefined
        ? this.data.proposals
        : this.data.proposals.filter((p) => p.conversationId === conversationId);
    return structuredClone(list);
  }

  async updateProposal(
    id: string,
    patch: Partial<Pick<Proposal, "status" | "txHash">>,
  ): Promise<Proposal> {
    return this.enqueueWrite(() => {
      const prop = this.data.proposals.find((p) => p.id === id);
      if (!prop) throw new Error(`Proposal not found: ${id}`);
      Object.assign(prop, patch, { updatedAt: nowIso() });
      return structuredClone(prop);
    });
  }

  async upsertVote(proposalId: string, memberId: string, support: boolean): Promise<Vote> {
    return this.enqueueWrite(() => {
      const existing = this.data.votes.find(
        (v) => v.proposalId === proposalId && v.memberId === memberId,
      );
      const now = nowIso();
      if (existing) {
        existing.support = support;
        existing.updatedAt = now;
        return structuredClone(existing);
      }
      const vote: Vote = {
        id: makeId("vote"),
        proposalId,
        memberId,
        support,
        createdAt: now,
        updatedAt: now,
      };
      this.data.votes.push(vote);
      return structuredClone(vote);
    });
  }

  async listVotesForProposal(proposalId: string): Promise<Vote[]> {
    await this.ensureInit();
    return structuredClone(this.data.votes.filter((v) => v.proposalId === proposalId));
  }

  // ----------------------------------------------------------------- Harvests

  async recordHarvest(input: CreateHarvestInput): Promise<HarvestRecord> {
    return this.enqueueWrite(() => {
      const record: HarvestRecord = {
        id: input.id ?? makeId("harv"),
        txHash: input.txHash,
        valueBeforeMicroUsdc: input.valueBeforeMicroUsdc,
        valueAfterMicroUsdc: input.valueAfterMicroUsdc,
        yieldMicroUsdc: input.yieldMicroUsdc,
        createdAt: nowIso(),
      };
      this.data.harvests.push(record);
      return structuredClone(record);
    });
  }

  async getLatestHarvest(): Promise<HarvestRecord | null> {
    await this.ensureInit();
    const last = this.data.harvests[this.data.harvests.length - 1];
    return last ? structuredClone(last) : null;
  }

  async listHarvests(): Promise<HarvestRecord[]> {
    await this.ensureInit();
    return structuredClone(this.data.harvests);
  }

  async getLastOnchainNav(): Promise<string | null> {
    await this.ensureInit();
    return this.data.lastOnchainNavMicroUsdc;
  }

  async setLastOnchainNav(valueMicroUsdc: string): Promise<void> {
    await this.enqueueWrite(() => {
      this.data.lastOnchainNavMicroUsdc = valueMicroUsdc;
    });
  }

  // ------------------------------------------------ Stripe webhook idempotency

  async hasProcessedStripeEvent(eventId: string): Promise<boolean> {
    await this.ensureInit();
    return this.data.processedStripeEvents.some((e) => e.eventId === eventId);
  }

  async markStripeEventProcessed(eventId: string, eventType: string): Promise<void> {
    await this.enqueueWrite(() => {
      if (this.data.processedStripeEvents.some((e) => e.eventId === eventId)) return;
      this.data.processedStripeEvents.push({
        eventId,
        eventType,
        processedAt: nowIso(),
      });
    });
  }

  // ----------------------------------------------------------- Scenario state

  async getScenarioState(conversationId: string): Promise<ScenarioState | null> {
    await this.ensureInit();
    const state = this.data.scenarioStates[conversationId];
    return state ? structuredClone(state) : null;
  }

  async saveScenarioState(conversationId: string, state: ScenarioState): Promise<void> {
    await this.enqueueWrite(() => {
      this.data.scenarioStates[conversationId] = structuredClone(state);
    });
  }
}
