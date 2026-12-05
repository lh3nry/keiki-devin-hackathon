import crypto, { randomInt } from "node:crypto";
import type { Database, ScenarioExpense, ScenarioGiftPurchase, ScenarioState } from "../db/index.js";

const DEFAULT_MEMBERS = ["Alex", "Jordan", "Sam", "Taylor"];

export function emptyScenarioState(): ScenarioState {
  return {
    santaPoolCents: 0,
    expenses: [],
    gifts: [],
  };
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function resolveMember(state: ScenarioState, person: string): string {
  const members = state.group?.members ?? DEFAULT_MEMBERS;
  const match = members.find((m) => m.toLowerCase() === person.trim().toLowerCase());
  if (!match) {
    throw new Error(`Unknown group member: ${person}.`);
  }
  return match;
}

export async function getOrInitScenarioState(
  db: Database,
  conversationId: string,
): Promise<ScenarioState> {
  const existing = await db.getScenarioState(conversationId);
  return existing ?? emptyScenarioState();
}

export async function getOrSetGroup(
  db: Database,
  conversationId: string,
  name?: string,
  members?: string[],
): Promise<{ name: string; members: string[]; currency: "USD" }> {
  const state = await getOrInitScenarioState(db, conversationId);
  const canReplaceDemo =
    members !== undefined &&
    state.group?.demoRoster === true &&
    state.expenses.length === 0 &&
    state.gifts.length === 0 &&
    state.santa === undefined &&
    state.santaPoolCents === 0;

  if (!state.group || canReplaceDemo) {
    const roster = (members ?? DEFAULT_MEMBERS).map((p) => p.trim());
    if (
      roster.length < 2 ||
      roster.some((p) => !p) ||
      new Set(roster.map((p) => p.toLowerCase())).size !== roster.length
    ) {
      throw new Error("Provide at least two distinct group members.");
    }
    state.group = {
      name: name?.trim() || state.group?.name || "Demo Group",
      members: roster,
      demoRoster: members === undefined,
    };
    await db.saveScenarioState(conversationId, state);
  }

  return {
    name: state.group.name,
    members: [...state.group.members],
    currency: "USD",
  };
}

export async function splitTripExpense(
  db: Database,
  conversationId: string,
  input: {
    description: string;
    paidBy: string;
    amountCents: number;
    participants: string[];
  },
): Promise<ScenarioExpense> {
  const state = await getOrInitScenarioState(db, conversationId);
  if (!state.group) {
    state.group = { name: "Demo Group", members: [...DEFAULT_MEMBERS], demoRoster: true };
  }
  const payer = resolveMember(state, input.paidBy);
  const participants = input.participants.map((p) => resolveMember(state, p));
  if (participants.length === 0 || new Set(participants).size !== participants.length) {
    throw new Error("Provide distinct members to split the expense among.");
  }

  const base = Math.floor(input.amountCents / participants.length);
  const remainder = input.amountCents % participants.length;
  const shares = participants.map((person, i) => ({
    person,
    amountCents: base + (i < remainder ? 1 : 0),
  }));

  const expense: ScenarioExpense = {
    id: makeId("exp"),
    description: input.description.trim(),
    paidBy: payer,
    amountCents: input.amountCents,
    shares,
    createdAt: new Date().toISOString(),
  };
  state.expenses.push(expense);
  await db.saveScenarioState(conversationId, state);
  return expense;
}

export function computeTripNet(
  state: ScenarioState,
): Array<{ person: string; amount_cents: number }> {
  const members = state.group?.members ?? DEFAULT_MEMBERS;
  const net = new Map<string, number>(members.map((m) => [m, 0]));
  for (const exp of state.expenses) {
    net.set(exp.paidBy, (net.get(exp.paidBy) ?? 0) + exp.amountCents);
    for (const share of exp.shares) {
      net.set(share.person, (net.get(share.person) ?? 0) - share.amountCents);
    }
  }
  return Array.from(net, ([person, amount_cents]) => ({ person, amount_cents }));
}

export async function drawSecretSanta(
  db: Database,
  conversationId: string,
  budgetCents: number,
): Promise<{ budget_cents: number; participant_count: number }> {
  const state = await getOrInitScenarioState(db, conversationId);
  if (!state.group) {
    state.group = { name: "Demo Group", members: [...DEFAULT_MEMBERS], demoRoster: true };
  }
  if (state.santa) {
    if (state.santa.budgetCents !== budgetCents) {
      throw new Error("Secret Santa already has a draw and budget in this conversation.");
    }
    return {
      budget_cents: state.santa.budgetCents,
      participant_count: state.santa.assignments.length,
    };
  }

  const givers = state.group.members;
  const recipients = [...givers];
  do {
    for (let i = recipients.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [recipients[i], recipients[j]] = [recipients[j], recipients[i]];
    }
  } while (givers.some((giver, i) => giver === recipients[i]));

  state.santa = {
    budgetCents,
    assignments: givers.map((giver, i) => ({ giver, recipient: recipients[i] })),
  };
  await db.saveScenarioState(conversationId, state);

  return {
    budget_cents: budgetCents,
    participant_count: givers.length,
  };
}

export async function creditSantaPool(
  db: Database,
  conversationId: string,
  amountCents: number,
): Promise<number> {
  const state = await getOrInitScenarioState(db, conversationId);
  state.santaPoolCents += amountCents;
  await db.saveScenarioState(conversationId, state);
  return state.santaPoolCents;
}

export async function debitSantaPool(
  db: Database,
  conversationId: string,
  amountCents: number,
): Promise<number> {
  const state = await getOrInitScenarioState(db, conversationId);
  state.santaPoolCents = Math.max(0, state.santaPoolCents - amountCents);
  await db.saveScenarioState(conversationId, state);
  return state.santaPoolCents;
}

export async function purchaseSecretSantaGift(
  db: Database,
  conversationId: string,
  input: {
    person: string;
    item: string;
    amountCents: number;
    confirmed?: boolean;
  },
): Promise<
  | {
      status: "confirmation_required";
      action: { kind: "gift"; person: string; item: string; amount_cents: number };
      reply_to_confirm: "CONFIRM";
    }
  | {
      status: "recorded";
      gift: ScenarioGiftPurchase;
      santa_pool_cents: number;
    }
> {
  const state = await getOrInitScenarioState(db, conversationId);
  if (!state.group) {
    state.group = { name: "Demo Group", members: [...DEFAULT_MEMBERS], demoRoster: true };
  }
  const person = resolveMember(state, input.person);
  if (!state.santa) {
    throw new Error("Draw Secret Santa assignments and set a budget first.");
  }
  const spent = state.gifts
    .filter((g) => g.person === person)
    .reduce((sum, g) => sum + g.amountCents, 0);
  if (input.amountCents > state.santa.budgetCents - spent) {
    throw new Error("That would exceed the Secret Santa budget for this recipient.");
  }
  if (input.amountCents > state.santaPoolCents) {
    throw new Error("Not enough money in the Secret Santa pool.");
  }

  if (input.confirmed === false) {
    return {
      status: "confirmation_required",
      action: {
        kind: "gift",
        person,
        item: input.item.trim(),
        amount_cents: input.amountCents,
      },
      reply_to_confirm: "CONFIRM",
    };
  }

  state.santaPoolCents -= input.amountCents;
  const gift: ScenarioGiftPurchase = {
    id: makeId("gift"),
    person,
    item: input.item.trim(),
    amountCents: input.amountCents,
    createdAt: new Date().toISOString(),
  };
  state.gifts.push(gift);
  await db.saveScenarioState(conversationId, state);

  return {
    status: "recorded",
    gift,
    santa_pool_cents: state.santaPoolCents,
  };
}
