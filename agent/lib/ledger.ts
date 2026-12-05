import { randomInt } from "node:crypto";
import { defineState } from "eve/context";

export const pools = ["fund", "santa"] as const;
export type Pool = (typeof pools)[number];

export type Payment =
  | { kind: "contribution" | "request"; person: string; amountCents: number; pool: Pool }
  | { kind: "payout"; person: string; amountCents: number }
  | { kind: "gift"; person: string; amountCents: number; item: string };

export type Confirmation = { confirmed: boolean; turn: string; reply: string };

const defaultMembers = ["Alex", "Jordan", "Sam", "Taylor"];

type LedgerState = {
  group?: { name: string; members: string[]; demoRoster: boolean };
  cash: Record<Pool, number>;
  payments: Payment[];
  pending?: { payment: Payment; turn: string };
  santa?: { budgetCents: number; assignments: { giver: string; recipient: string }[] };
  expenses: {
    description: string;
    paidBy: string;
    amountCents: number;
    shares: { person: string; amountCents: number }[];
  }[];
};

function initialLedger(): LedgerState {
  return { cash: { fund: 0, santa: 0 }, payments: [], expenses: [] };
}

export class MockLedger {
  private readonly state: LedgerState;

  constructor(state: LedgerState = initialLedger()) {
    this.state = state;
  }

  getGroup(name?: string, members?: string[]) {
    const { group, payments, expenses, pending, santa } = this.state;
    const replaceDemo = members && group?.demoRoster && !payments.length && !expenses.length && !pending && !santa;
    if (!this.state.group || replaceDemo) {
      const roster = (members ?? defaultMembers).map((person) => person.trim());
      if (roster.length < 2 || roster.some((person) => !person) ||
        new Set(roster.map((person) => person.toLowerCase())).size !== roster.length) {
        throw new Error("Provide at least two distinct group members.");
      }
      this.state.group = { name: name ?? group?.name ?? "Demo Group", members: roster, demoRoster: members === undefined };
    }
    return { name: this.state.group.name, members: [...this.state.group.members], currency: "USD", mock: true };
  }

  private member(person: string) {
    const member = this.getGroup().members.find(
      (name) => name.toLowerCase() === person.trim().toLowerCase(),
    );
    if (!member) throw new Error(`Unknown group member: ${person}.`);
    return member;
  }

  private validateAmount(amountCents: number) {
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new Error("Use a positive whole number of USD cents.");
    }
  }

  getBalances() {
    const tripNet = new Map(this.getGroup().members.map((person) => [person, 0]));
    for (const expense of this.state.expenses) {
      tripNet.set(expense.paidBy, tripNet.get(expense.paidBy)! + expense.amountCents);
      for (const share of expense.shares) {
        tripNet.set(share.person, tripNet.get(share.person)! - share.amountCents);
      }
    }
    return {
      mock: true,
      balanceCents: { ...this.state.cash },
      tripNet: Array.from(tripNet, ([person, amountCents]) => ({ person, amountCents })),
      payments: this.state.payments.map((payment) => ({ ...payment })),
    };
  }

  splitExpense(description: string, paidBy: string, amountCents: number, people: string[]) {
    this.validateAmount(amountCents);
    const payer = this.member(paidBy);
    const participants = people.map((person) => this.member(person));
    if (!participants.length || new Set(participants).size !== participants.length) {
      throw new Error("Provide distinct members to split the expense among.");
    }
    const base = Math.floor(amountCents / participants.length);
    const remainder = amountCents % participants.length;
    const shares = participants.map((person, i) => ({
      person,
      amountCents: base + Number(i < remainder),
    }));
    this.state.expenses.push({ description, paidBy: payer, amountCents, shares });
    return { mock: true, description, paidBy: payer, amountCents, shares: shares.map((share) => ({ ...share })) };
  }

  drawSecretSanta(budgetCents: number) {
    this.validateAmount(budgetCents);
    if (this.state.santa) {
      if (budgetCents !== this.state.santa.budgetCents) {
        throw new Error("Secret Santa already has a draw and budget in this thread.");
      }
      return structuredClone(this.state.santa);
    }
    const givers = this.getGroup().members;
    const recipients = [...givers];
    do {
      for (let i = recipients.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [recipients[i], recipients[j]] = [recipients[j], recipients[i]];
      }
    } while (givers.some((giver, i) => giver === recipients[i]));
    this.state.santa = { budgetCents, assignments: givers.map((giver, i) => ({ giver, recipient: recipients[i] })) };
    return structuredClone(this.state.santa);
  }

  payment(payment: Payment, { confirmed, turn, reply }: Confirmation) {
    this.validateAmount(payment.amountCents);
    const action = { ...payment, person: this.member(payment.person) };
    const { person, amountCents } = action;
    if (action.kind === "payout" && amountCents > this.state.cash.fund) {
      throw new Error("Not enough money in the mock group fund.");
    }
    if (action.kind === "gift") {
      if (!this.state.santa) throw new Error("Draw Secret Santa assignments and set a budget first.");
      const spent = this.state.payments
        .filter((entry) => entry.kind === "gift" && entry.person === person)
        .reduce((total, entry) => total + entry.amountCents, 0);
      if (amountCents > this.state.santa.budgetCents - spent) {
        throw new Error("That would exceed the Secret Santa budget for this recipient.");
      }
      if (amountCents > this.state.cash.santa) throw new Error("Not enough money in the mock Secret Santa pool.");
    }

    if (confirmed !== true) {
      this.state.pending = { payment: action, turn };
      return { mock: true, status: "confirmation_required", action, replyToConfirm: "CONFIRM" };
    }
    if (!this.state.pending || this.state.pending.turn === turn ||
      !/^(?:confirm|yes)[.!]?$/i.test(reply.trim()) ||
      JSON.stringify(this.state.pending.payment) !== JSON.stringify(action)) {
      throw new Error("First preview this exact action, then wait for a separate confirmation in the thread.");
    }

    delete this.state.pending;
    switch (action.kind) {
      case "contribution":
        this.state.cash[action.pool] += amountCents;
        break;
      case "payout":
        this.state.cash.fund -= amountCents;
        break;
      case "gift":
        this.state.cash.santa -= amountCents;
        break;
    }
    this.state.payments.push(action);
    return { mock: true, status: "recorded", action: { ...action } };
  }
}

const ledgerState = defineState("group-payments.ledger", initialLedger);

export function withLedger<T>(operation: (ledger: MockLedger) => T): T {
  let result!: T;
  ledgerState.update((current) => {
    const next = structuredClone(current);
    result = operation(new MockLedger(next));
    return next;
  });
  return result;
}
