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
  /** Curve swap costs borne by this member on deposits and rebalances, in micro-USDC; may be negative if a swap paid a bonus. */
  swapCostMicroUsdc?: string;
  /** Set when a participant_left event reports they left this group; cleared when they're seen in it again. */
  leftGroupAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type PaymentRequestStatus = "pending" | "completed" | "expired" | "cancelled";

export interface PaymentRequest {
  id: string;
  memberId: string;
  conversationId: string;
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
