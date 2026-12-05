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
  Proposal,
  ScenarioState,
  UpsertMemberInput,
  Vote,
} from "./types.js";

/**
 * Storage-agnostic database interface.
 * Implement this interface to swap the local JSON file store for Postgres/SQLite later.
 */
export interface Database {
  readonly driver: string;

  init(): Promise<void>;
  close(): Promise<void>;

  // Members
  getMemberById(id: string): Promise<Member | null>;
  getMemberByKeikiSenderId(keikiSenderId: string, conversationId?: string): Promise<Member | null>;
  upsertMember(input: UpsertMemberInput): Promise<Member>;
  updateMember(
    id: string,
    patch: Partial<
      Pick<Member, "displayName" | "stripeCustomerId" | "principalMicroUsdc" | "accruedYieldMicroUsdc">
    >,
  ): Promise<Member>;
  listMembers(conversationId?: string): Promise<Member[]>;

  // Payment requests
  createPaymentRequest(input: CreatePaymentRequestInput): Promise<PaymentRequest>;
  getPaymentRequestById(id: string): Promise<PaymentRequest | null>;
  getPaymentRequestByCheckoutId(checkoutSessionId: string): Promise<PaymentRequest | null>;
  updatePaymentRequestStatus(id: string, status: PaymentRequestStatus): Promise<PaymentRequest>;
  listPaymentRequests(conversationId?: string): Promise<PaymentRequest[]>;

  // Payments
  createPayment(input: CreatePaymentInput): Promise<Payment>;
  getPaymentById(id: string): Promise<Payment | null>;
  getPaymentByStripeEventId(stripeEventId: string): Promise<Payment | null>;
  getPaymentByPaymentIntentId(paymentIntentId: string): Promise<Payment | null>;
  listPendingPayments(conversationId?: string): Promise<Payment[]>;
  listPayments(conversationId?: string): Promise<Payment[]>;
  /** Atomically moves every settled payment of the conversation to "allocating" and returns them. */
  claimPendingPayments(conversationId?: string): Promise<Payment[]>;
  /** Moves "allocating" payments back to "settled" after an allocation that provably did not deposit. */
  releaseClaimedPayments(paymentIds: string[]): Promise<Payment[]>;
  markPaymentsAllocated(paymentIds: string[], allocationId: string): Promise<Payment[]>;
  updatePaymentStatus(id: string, status: PaymentStatus): Promise<Payment>;

  // Allocations
  createAllocation(input: CreateAllocationInput): Promise<Allocation>;
  listAllocations(conversationId?: string): Promise<Allocation[]>;

  // Proposals & Votes
  createProposal(input: CreateProposalInput): Promise<Proposal>;
  getProposalById(id: string): Promise<Proposal | null>;
  getOpenProposal(conversationId: string): Promise<Proposal | null>;
  listProposals(conversationId?: string): Promise<Proposal[]>;
  updateProposal(
    id: string,
    patch: Partial<Pick<Proposal, "status" | "txHash">>,
  ): Promise<Proposal>;
  upsertVote(proposalId: string, memberId: string, support: boolean): Promise<Vote>;
  listVotesForProposal(proposalId: string): Promise<Vote[]>;

  // Harvests & Onchain NAV watermark
  recordHarvest(input: CreateHarvestInput): Promise<HarvestRecord>;
  getLatestHarvest(): Promise<HarvestRecord | null>;
  listHarvests(): Promise<HarvestRecord[]>;
  getLastOnchainNav(): Promise<string | null>;
  setLastOnchainNav(valueMicroUsdc: string): Promise<void>;

  // Stripe webhook idempotency
  hasProcessedStripeEvent(eventId: string): Promise<boolean>;
  markStripeEventProcessed(eventId: string, eventType: string): Promise<void>;

  // Scenario state (Group Trip / Secret Santa roster, splits, draws, gift pool)
  getScenarioState(conversationId: string): Promise<ScenarioState | null>;
  saveScenarioState(conversationId: string, state: ScenarioState): Promise<void>;
}
