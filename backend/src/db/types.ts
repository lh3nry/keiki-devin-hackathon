export interface Member {
  id: string;
  keikiSenderId: string;
  conversationId: string;
  displayName?: string;
  stripeCustomerId?: string;
  /** Contributed principal in micro-USDC (6 decimals, integer string). */
  principalMicroUsdc: string;
  /** Accrued off-chain yield share in micro-USDC (6 decimals, integer string). */
  accruedYieldMicroUsdc: string;
  createdAt: string;
  updatedAt: string;
}

export type ScenarioPool = "fund" | "santa" | "trip";

export type PaymentRequestStatus = "pending" | "completed" | "expired" | "cancelled";

export interface PaymentRequest {
  id: string;
  memberId: string;
  conversationId: string;
  agentId?: string;
  pool?: ScenarioPool;
  person?: string;
  collect?: boolean;
  amountCents: number;
  stripeCheckoutSessionId: string;
  checkoutUrl: string;
  status: PaymentRequestStatus;
  createdAt: string;
  updatedAt: string;
}

export type PaymentStatus = "settled" | "allocating" | "allocated" | "refunded" | "disputed";

export interface Payment {
  id: string;
  stripeEventId: string;
  stripeCheckoutSessionId?: string;
  stripePaymentIntentId?: string;
  paymentRequestId?: string;
  memberId: string;
  conversationId: string;
  agentId?: string;
  pool?: ScenarioPool;
  person?: string;
  collect?: boolean;
  amountCents: number;
  status: PaymentStatus;
  allocationId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Allocation {
  id: string;
  conversationId: string;
  paymentIds: string[];
  totalAmountCents: number;
  mintedMicroUsdc: string;
  txHash: string;
  valueBeforeMicroUsdc: string;
  valueAfterMicroUsdc: string;
  createdAt: string;
}

export type ProposalStatus = "open" | "passed" | "rejected" | "expired" | "executed";

export interface Proposal {
  id: string;
  conversationId: string;
  proposerMemberId: string;
  /** Target allocation weights by token symbol, summing to 10000 bps. */
  targetWeightsBps: Record<string, number>;
  rationale: string;
  status: ProposalStatus;
  thresholdBps: number;
  deadlineAt: string;
  txHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Vote {
  id: string;
  proposalId: string;
  memberId: string;
  support: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HarvestRecord {
  id: string;
  txHash?: string;
  valueBeforeMicroUsdc: string;
  valueAfterMicroUsdc: string;
  yieldMicroUsdc: string;
  createdAt: string;
}

export interface ProcessedStripeEvent {
  eventId: string;
  eventType: string;
  processedAt: string;
}

export interface UpsertMemberInput {
  keikiSenderId: string;
  conversationId: string;
  displayName?: string;
  stripeCustomerId?: string;
}

export interface CreatePaymentRequestInput {
  id?: string;
  memberId: string;
  conversationId: string;
  agentId?: string;
  pool?: ScenarioPool;
  person?: string;
  collect?: boolean;
  amountCents: number;
  stripeCheckoutSessionId: string;
  checkoutUrl: string;
  status?: PaymentRequestStatus;
}

export interface CreatePaymentInput {
  id?: string;
  stripeEventId: string;
  stripeCheckoutSessionId?: string;
  stripePaymentIntentId?: string;
  paymentRequestId?: string;
  memberId: string;
  conversationId: string;
  agentId?: string;
  pool?: ScenarioPool;
  person?: string;
  collect?: boolean;
  amountCents: number;
  status?: PaymentStatus;
}

export interface CreateAllocationInput {
  id?: string;
  conversationId: string;
  paymentIds: string[];
  totalAmountCents: number;
  mintedMicroUsdc: string;
  txHash: string;
  valueBeforeMicroUsdc: string;
  valueAfterMicroUsdc: string;
}

export interface CreateProposalInput {
  id?: string;
  conversationId: string;
  proposerMemberId: string;
  targetWeightsBps: Record<string, number>;
  rationale: string;
  thresholdBps: number;
  deadlineAt: string;
}

export interface CreateHarvestInput {
  id?: string;
  txHash?: string;
  valueBeforeMicroUsdc: string;
  valueAfterMicroUsdc: string;
  yieldMicroUsdc: string;
}

export interface ScenarioExpenseShare {
  person: string;
  amountCents: number;
}

export interface ScenarioExpense {
  id: string;
  description: string;
  paidBy: string;
  amountCents: number;
  shares: ScenarioExpenseShare[];
  createdAt: string;
}

export interface ScenarioGiftPurchase {
  id: string;
  person: string;
  item: string;
  amountCents: number;
  createdAt: string;
}

export interface ScenarioState {
  group?: {
    name: string;
    members: string[];
    demoRoster: boolean;
  };
  santaPoolCents: number;
  santa?: {
    budgetCents: number;
    assignments: Array<{ giver: string; recipient: string }>;
  };
  expenses: ScenarioExpense[];
  gifts: ScenarioGiftPurchase[];
}
