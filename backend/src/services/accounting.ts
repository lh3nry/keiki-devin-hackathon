import type { Database, Member, Proposal, Vote } from "../db/index.js";

export const BPS = 10_000;
export const MICRO_USDC_PER_CENT = 10_000n; // 1 cent = 0.01 USDC = 10,000 micro-USDC (6 decimals)

/**
 * Enforces the 1:1 mint rule: settled cents * 10^4 = micro-USDC at 6 decimals.
 */
export function centsToMicroUsdc(amountCents: number): bigint {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Error(`Invalid amountCents: ${amountCents}. Must be a positive integer.`);
  }
  return BigInt(amountCents) * MICRO_USDC_PER_CENT;
}

export function formatUsdFromMicroUsdc(microUsdc: bigint): string {
  const negative = microUsdc < 0n;
  const abs = negative ? -microUsdc : microUsdc;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").slice(0, 2);
  return `${negative ? "-" : ""}$${whole.toString()}.${frac}`;
}

export function formatUsdFromCents(amountCents: number): string {
  return `$${(amountCents / 100).toFixed(2)}`;
}

export function memberSwapCostMicroUsdc(member: Member): bigint {
  return BigInt(member.swapCostMicroUsdc ?? "0");
}

/** The member's claim on the vault: paid principal plus yield minus swap costs. */
export function memberTotalMicroUsdc(member: Member): bigint {
  return (
    BigInt(member.principalMicroUsdc) +
    BigInt(member.accruedYieldMicroUsdc) -
    memberSwapCostMicroUsdc(member)
  );
}

/** Splits `amount` in proportion to `weights`, giving the rounding remainder to the last weight. */
export function splitProRata(amount: bigint, weights: bigint[]): bigint[] {
  const total = weights.reduce((a, w) => a + w, 0n);
  if (total === 0n) return weights.map(() => 0n);
  let assigned = 0n;
  return weights.map((w, i) => {
    const share = i === weights.length - 1 ? amount - assigned : (amount * w) / total;
    assigned += share;
    return share;
  });
}

async function addSwapCost(db: Database, memberId: string, cost: bigint): Promise<void> {
  if (cost === 0n) return;
  const member = await db.getMemberById(memberId);
  if (!member) return;
  await db.updateMember(member.id, {
    swapCostMicroUsdc: (memberSwapCostMicroUsdc(member) + cost).toString(),
  });
}

/**
 * Books a deposit: each payer gets their paid cents as principal and bears their pro-rata share of
 * the Curve swap cost, `minted - (valueAfter - valueBefore)`, so member totals match the vault exactly.
 */
export async function creditDeposit(
  db: Database,
  payments: Array<{ memberId: string; amountCents: number }>,
  valueBeforeMicroUsdc: bigint,
  valueAfterMicroUsdc: bigint,
): Promise<{ addedMicroUsdc: bigint; swapCostMicroUsdc: bigint }> {
  const minted = payments.reduce((a, p) => a + centsToMicroUsdc(p.amountCents), 0n);
  const addedMicroUsdc = valueAfterMicroUsdc - valueBeforeMicroUsdc;
  const swapCostMicroUsdc = minted - addedMicroUsdc;
  const costs = splitProRata(
    swapCostMicroUsdc,
    payments.map((p) => centsToMicroUsdc(p.amountCents)),
  );

  for (let i = 0; i < payments.length; i++) {
    const member = await db.getMemberById(payments[i].memberId);
    if (!member) continue;
    await db.updateMember(member.id, {
      principalMicroUsdc: (
        BigInt(member.principalMicroUsdc) + centsToMicroUsdc(payments[i].amountCents)
      ).toString(),
      swapCostMicroUsdc: (memberSwapCostMicroUsdc(member) + costs[i]).toString(),
    });
  }
  return { addedMicroUsdc, swapCostMicroUsdc };
}

/**
 * Charges the value lost in a rebalance (`valueBefore - valueAfter`, Curve swap fees) to members
 * pro rata by their current totals.
 */
export async function chargeRebalanceCost(
  db: Database,
  valueBeforeMicroUsdc: bigint,
  valueAfterMicroUsdc: bigint,
  conversationId?: string,
): Promise<{ swapCostMicroUsdc: bigint }> {
  const swapCostMicroUsdc = valueBeforeMicroUsdc - valueAfterMicroUsdc;
  if (swapCostMicroUsdc === 0n) return { swapCostMicroUsdc };
  const members = (await db.listMembers(conversationId)).filter((m) => memberTotalMicroUsdc(m) > 0n);
  const costs = splitProRata(swapCostMicroUsdc, members.map(memberTotalMicroUsdc));
  for (let i = 0; i < members.length; i++) {
    await addSwapCost(db, members[i].id, costs[i]);
  }
  return { swapCostMicroUsdc };
}

export function totalPoolMicroUsdc(members: Member[]): bigint {
  return members.reduce((acc, m) => acc + memberTotalMicroUsdc(m), 0n);
}

export function memberWeightBps(member: Member, allMembers: Member[]): number {
  const total = totalPoolMicroUsdc(allMembers);
  if (total === 0n) return 0;
  return Number((memberTotalMicroUsdc(member) * BigInt(BPS)) / total);
}

/**
 * Splits harvested yield (`valueAfter - valueBefore`) pro-rata across members by current balance.
 * Follows the FundVault harvest-first rule: NAV only moves at harvest, so the delta is exact yield.
 */
export async function distributeHarvestYield(
  db: Database,
  valueBeforeMicroUsdc: bigint,
  valueAfterMicroUsdc: bigint,
  txHash?: string,
  conversationId?: string,
): Promise<{ yieldMicroUsdc: bigint }> {
  const yieldMicroUsdc = valueAfterMicroUsdc - valueBeforeMicroUsdc;

  await db.recordHarvest({
    txHash,
    valueBeforeMicroUsdc: valueBeforeMicroUsdc.toString(),
    valueAfterMicroUsdc: valueAfterMicroUsdc.toString(),
    yieldMicroUsdc: yieldMicroUsdc.toString(),
  });

  if (yieldMicroUsdc <= 0n) {
    return { yieldMicroUsdc };
  }

  const members = await db.listMembers(conversationId);
  const activeMembers = members.filter((m) => memberTotalMicroUsdc(m) > 0n);
  const total = activeMembers.reduce((acc, m) => acc + memberTotalMicroUsdc(m), 0n);
  if (total === 0n) {
    return { yieldMicroUsdc };
  }

  let distributed = 0n;
  for (let i = 0; i < activeMembers.length; i++) {
    const member = activeMembers[i];
    const isLast = i === activeMembers.length - 1;
    const share = isLast
      ? yieldMicroUsdc - distributed
      : (yieldMicroUsdc * memberTotalMicroUsdc(member)) / total;
    distributed += share;
    if (share > 0n) {
      const nextYield = BigInt(member.accruedYieldMicroUsdc) + share;
      await db.updateMember(member.id, {
        accruedYieldMicroUsdc: nextYield.toString(),
      });
    }
  }

  return { yieldMicroUsdc };
}

/**
 * Reconciles yield accrued before a balance-changing onchain op (`deposit` or `rebalance`).
 * Because Curve swap fees can make the previous post-deposit NAV slightly lower than contributed
 * principal, comparing `valueBefore` against the stored `lastOnchainNav` captures exact yield.
 */
export async function reconcilePreOpHarvest(
  db: Database,
  valueBeforeMicroUsdc: bigint,
  txHash?: string,
  conversationId?: string,
): Promise<{ yieldMicroUsdc: bigint }> {
  const lastNavRaw = await db.getLastOnchainNav();
  if (lastNavRaw === null) {
    return { yieldMicroUsdc: 0n };
  }
  const lastNav = BigInt(lastNavRaw);
  if (valueBeforeMicroUsdc <= lastNav) {
    return { yieldMicroUsdc: 0n };
  }
  return distributeHarvestYield(db, lastNav, valueBeforeMicroUsdc, txHash, conversationId);
}

/**
 * Applies an explicit `FundVault.harvest()` result: distributes `valueAfter - lastOnchainNav`
 * pro-rata across members and advances the watermark. Measuring from the watermark rather than the
 * event's `valueBefore` also books yield harvested outside FundVault (e.g. `YieldDistributor.setApr`).
 */
export async function applyExplicitHarvest(
  db: Database,
  valueBeforeMicroUsdc: bigint,
  valueAfterMicroUsdc: bigint,
  txHash?: string,
  conversationId?: string,
): Promise<{ yieldMicroUsdc: bigint }> {
  const lastNavRaw = await db.getLastOnchainNav();
  const baseline = lastNavRaw === null ? valueBeforeMicroUsdc : BigInt(lastNavRaw);
  const result = await distributeHarvestYield(
    db,
    baseline,
    valueAfterMicroUsdc,
    txHash,
    conversationId,
  );
  await db.setLastOnchainNav(valueAfterMicroUsdc.toString());
  return result;
}

/**
 * Adjusts a member's principal downward when an already-allocated payment is refunded.
 */
export async function applyRefundToMember(
  db: Database,
  memberId: string,
  refundAmountCents: number,
): Promise<{ previousPrincipalMicroUsdc: string; newPrincipalMicroUsdc: string } | null> {
  const member = await db.getMemberById(memberId);
  if (!member || refundAmountCents <= 0) return null;
  const prev = BigInt(member.principalMicroUsdc);
  const delta = centsToMicroUsdc(refundAmountCents);
  const next = prev > delta ? prev - delta : 0n;
  await db.updateMember(member.id, { principalMicroUsdc: next.toString() });
  return {
    previousPrincipalMicroUsdc: prev.toString(),
    newPrincipalMicroUsdc: next.toString(),
  };
}

export interface VoteTally {
  proposalId: string;
  yesWeightMicroUsdc: string;
  noWeightMicroUsdc: string;
  totalWeightMicroUsdc: string;
  yesBps: number;
  noBps: number;
  thresholdBps: number;
  passed: boolean;
  expired: boolean;
  voterCount: number;
  nonVoterIds: string[];
}

export function tallyProposalVotes(
  proposal: Proposal,
  members: Member[],
  votes: Vote[],
  nowMs = Date.now(),
): VoteTally {
  const memberMap = new Map(members.map((m) => [m.id, m]));
  const totalWeight = totalPoolMicroUsdc(members);

  let yesWeight = 0n;
  let noWeight = 0n;
  const votedIds = new Set<string>();

  for (const vote of votes) {
    const member = memberMap.get(vote.memberId);
    if (!member) continue;
    const weight = memberTotalMicroUsdc(member);
    votedIds.add(member.id);
    if (vote.support) {
      yesWeight += weight;
    } else {
      noWeight += weight;
    }
  }

  const yesBps = totalWeight > 0n ? Number((yesWeight * BigInt(BPS)) / totalWeight) : 0;
  const noBps = totalWeight > 0n ? Number((noWeight * BigInt(BPS)) / totalWeight) : 0;
  const expired = nowMs > Date.parse(proposal.deadlineAt);
  const passed = totalWeight > 0n && yesBps >= proposal.thresholdBps;

  const nonVoterIds = members
    .filter((m) => memberTotalMicroUsdc(m) > 0n && !votedIds.has(m.id))
    .map((m) => m.keikiSenderId);

  return {
    proposalId: proposal.id,
    yesWeightMicroUsdc: yesWeight.toString(),
    noWeightMicroUsdc: noWeight.toString(),
    totalWeightMicroUsdc: totalWeight.toString(),
    yesBps,
    noBps,
    thresholdBps: proposal.thresholdBps,
    passed,
    expired,
    voterCount: votedIds.size,
    nonVoterIds,
  };
}

/**
 * Validates target allocation weights against the allowlist, 100% sum, and max shift per proposal.
 */
export function validateTargetWeights(
  currentWeightsBps: Record<string, number>,
  targetWeightsBps: Record<string, number>,
  allowedSymbols: string[],
  maxShiftBps: number,
): void {
  const allowed = new Set(allowedSymbols);
  for (const symbol of Object.keys(targetWeightsBps)) {
    if (!allowed.has(symbol)) {
      throw new Error(
        `Unknown strategy/token "${symbol}". Allowed: ${allowedSymbols.join(", ")}.`,
      );
    }
  }

  let sum = 0;
  for (const symbol of allowedSymbols) {
    const val = targetWeightsBps[symbol] ?? 0;
    if (!Number.isInteger(val) || val < 0 || val > BPS) {
      throw new Error(`Invalid weight for ${symbol}: ${val}. Must be an integer 0..${BPS}.`);
    }
    sum += val;
  }

  if (sum !== BPS) {
    throw new Error(`Target weights must sum to ${BPS} bps (100%), got ${sum}.`);
  }

  let totalAbsDiff = 0;
  for (const symbol of allowedSymbols) {
    const curr = currentWeightsBps[symbol] ?? 0;
    const next = targetWeightsBps[symbol] ?? 0;
    totalAbsDiff += Math.abs(next - curr);
  }
  const shiftBps = totalAbsDiff / 2;
  if (shiftBps > maxShiftBps) {
    throw new Error(
      `Weight shift of ${shiftBps} bps exceeds maximum allowed shift of ${maxShiftBps} bps per proposal.`,
    );
  }
}
