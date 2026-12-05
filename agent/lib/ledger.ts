import { randomInt } from "node:crypto";

export const pools = ["fund", "santa"] as const;
export type Pool = (typeof pools)[number];

export type Payment =
  | { kind: "contribution" | "request"; person: string; amountCents: number; pool: Pool }
  | { kind: "payout"; person: string; amountCents: number }
  | { kind: "gift"; person: string; amountCents: number; item: string };

export type Confirmation = { confirmed: boolean; turn: string; reply: string };

const defaultMembers = ["Alex", "Jordan", "Sam", "Taylor"];

export class MockLedger {
  private group?: { name: string; members: string[] };
  private cash = { fund: 0, santa: 0 };
  private payments: Payment[] = [];
  private pending?: { payment: Payment; turn: string };
  private santa?: { budgetCents: number; assignments: { giver: string; recipient: string }[] };
  private expenses: {
    description: string;
    paidBy: string;
    amountCents: number;
    shares: { person: string; amountCents: number }[];
  }[] = [];

  getGroup(name?: string, members?: string[]) {
    if (!this.group) {
      const roster = (members ?? defaultMembers).map((person) => person.trim());
      if (roster.length < 2 || roster.some((person) => !person) ||
        new Set(roster.map((person) => person.toLowerCase())).size !== roster.length) {
        throw new Error("Provide at least two distinct group members.");
      }
      this.group = { name: name ?? "Demo Group", members: roster };
    }
    return { ...this.group, members: [...this.group.members], currency: "USD", mock: true };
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
    for (const expense of this.expenses) {
      tripNet.set(expense.paidBy, tripNet.get(expense.paidBy)! + expense.amountCents);
      for (const share of expense.shares) {
        tripNet.set(share.person, tripNet.get(share.person)! - share.amountCents);
      }
    }
    return {
      mock: true,
      balanceCents: { ...this.cash },
      tripNet: Array.from(tripNet, ([person, amountCents]) => ({ person, amountCents })),
      payments: this.payments.map((payment) => ({ ...payment })),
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
    this.expenses.push({ description, paidBy: payer, amountCents, shares });
    return { mock: true, description, paidBy: payer, amountCents, shares: shares.map((share) => ({ ...share })) };
  }

  drawSecretSanta(budgetCents: number) {
    this.validateAmount(budgetCents);
    if (this.santa) {
      if (budgetCents !== this.santa.budgetCents) {
        throw new Error("Secret Santa already has a draw and budget in this thread.");
      }
      return structuredClone(this.santa);
    }
    const givers = this.getGroup().members;
    const recipients = [...givers];
    do {
      for (let i = recipients.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [recipients[i], recipients[j]] = [recipients[j], recipients[i]];
      }
    } while (givers.some((giver, i) => giver === recipients[i]));
    this.santa = { budgetCents, assignments: givers.map((giver, i) => ({ giver, recipient: recipients[i] })) };
    return structuredClone(this.santa);
  }

  payment(payment: Payment, { confirmed, turn, reply }: Confirmation) {
    this.validateAmount(payment.amountCents);
    const action = { ...payment, person: this.member(payment.person) };
    const { person, amountCents } = action;
    if (action.kind === "payout" && amountCents > this.cash.fund) {
      throw new Error("Not enough money in the mock group fund.");
    }
    if (action.kind === "gift") {
      if (!this.santa) throw new Error("Draw Secret Santa assignments and set a budget first.");
      const spent = this.payments
        .filter((entry) => entry.kind === "gift" && entry.person === person)
        .reduce((total, entry) => total + entry.amountCents, 0);
      if (amountCents > this.santa.budgetCents - spent) {
        throw new Error("That would exceed the Secret Santa budget for this recipient.");
      }
      if (amountCents > this.cash.santa) throw new Error("Not enough money in the mock Secret Santa pool.");
    }

    if (confirmed !== true) {
      this.pending = { payment: action, turn };
      return { mock: true, status: "confirmation_required", action, replyToConfirm: "CONFIRM" };
    }
    if (!this.pending || this.pending.turn === turn ||
      !/^(?:confirm|yes)[.!]?$/i.test(reply.trim()) ||
      JSON.stringify(this.pending.payment) !== JSON.stringify(action)) {
      throw new Error("First preview this exact action, then wait for a separate confirmation in the thread.");
    }

    this.pending = undefined;
    switch (action.kind) {
      case "contribution":
        this.cash[action.pool] += amountCents;
        break;
      case "payout":
        this.cash.fund -= amountCents;
        break;
      case "gift":
        this.cash.santa -= amountCents;
        break;
    }
    this.payments.push(action);
    return { mock: true, status: "recorded", action: { ...action } };
  }
}

const ledgers = new Map<string, MockLedger>();

export function ledgerFor(sessionId: string) {
  let ledger = ledgers.get(sessionId);
  if (!ledger) {
    ledger = new MockLedger();
    ledgers.set(sessionId, ledger);
  }
  return ledger;
}
