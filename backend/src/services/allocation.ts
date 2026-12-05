import type { Allocation, Database, Member, Payment } from "../db/index.js";
import {
  centsToMicroUsdc,
  creditDeposit,
  reconcilePreOpHarvest,
  totalPoolMicroUsdc,
} from "./accounting.js";
import { ChainTxError, type ChainClient, type ChainMutationResult } from "./chain.js";

/** The deposit was broadcast but its outcome is unknown; the payments stay "allocating". */
export class AllocationUncertainError extends Error {
  constructor(
    readonly txHash: string | undefined,
    readonly paymentIds: string[],
  ) {
    super(
      `Deposit ${txHash} was sent but its outcome is unknown. Payments ${paymentIds.join(", ")} stay "allocating" until reconciled by hand.`,
    );
  }
}

export interface AllocationOutcome {
  allocation: Allocation;
  payments: Payment[];
  totalAmountCents: number;
  mintedMicroUsdc: bigint;
  addedMicroUsdc: bigint;
  swapCostMicroUsdc: bigint;
  harvestedYieldMicroUsdc: bigint;
  chain: ChainMutationResult;
  members: Member[];
  poolTotalMicroUsdc: bigint;
}

/**
 * Mints and deposits every settled payment of the conversation (1:1) and books it.
 * Returns null when nothing is pending. Claiming first makes concurrent calls deposit each payment once.
 */
export async function allocatePendingPayments(
  db: Database,
  chain: ChainClient,
  conversationId?: string,
): Promise<AllocationOutcome | null> {
  const payments = await db.claimPendingPayments(conversationId);
  if (payments.length === 0) return null;

  const totalAmountCents = payments.reduce((sum, p) => sum + p.amountCents, 0);
  const mintedMicroUsdc = payments.reduce((sum, p) => sum + centsToMicroUsdc(p.amountCents), 0n);
  const paymentIds = payments.map((p) => p.id);

  let chainRes: ChainMutationResult;
  try {
    chainRes = await chain.mintAndDeposit(mintedMicroUsdc);
  } catch (err) {
    if (err instanceof ChainTxError && err.uncertain) {
      throw new AllocationUncertainError(err.txHash, paymentIds);
    }
    await db.releaseClaimedPayments(paymentIds);
    throw err;
  }

  const valueBefore = BigInt(chainRes.valueBeforeMicroUsdc);
  const valueAfter = BigInt(chainRes.valueAfterMicroUsdc);
  const { yieldMicroUsdc: harvestedYieldMicroUsdc } = await reconcilePreOpHarvest(
    db,
    valueBefore,
    chainRes.txHash,
    conversationId,
  );
  const { addedMicroUsdc, swapCostMicroUsdc } = await creditDeposit(db, payments, valueBefore, valueAfter);
  await db.setLastOnchainNav(chainRes.valueAfterMicroUsdc);

  const allocation = await db.createAllocation({
    conversationId: conversationId ?? "default",
    paymentIds,
    totalAmountCents,
    mintedMicroUsdc: mintedMicroUsdc.toString(),
    txHash: chainRes.txHash,
    valueBeforeMicroUsdc: chainRes.valueBeforeMicroUsdc,
    valueAfterMicroUsdc: chainRes.valueAfterMicroUsdc,
  });
  await db.markPaymentsAllocated(paymentIds, allocation.id);

  const members = await db.listMembers(conversationId);
  return {
    allocation,
    payments,
    totalAmountCents,
    mintedMicroUsdc,
    addedMicroUsdc,
    swapCostMicroUsdc,
    harvestedYieldMicroUsdc,
    chain: chainRes,
    members,
    poolTotalMicroUsdc: totalPoolMicroUsdc(members),
  };
}
