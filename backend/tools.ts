import { z } from "zod";
import { MockLedger, pools, type Confirmation } from "./ledger.ts";

type Turn = { direct: boolean; id?: string; reply?: string };
const name = z.string().trim().min(1).max(80);
const cents = z.number().int().min(1).max(100_000_000);
const pool = z.enum(pools);
const payment = {
  person: name,
  amountCents: cents,
  confirmed: z.boolean().describe("False to preview; true only after a separate confirmation in the same private chat."),
};

function define<T>(description: string, schema: z.ZodType<T>, run: (ledger: MockLedger, input: T, turn: Turn) => unknown) {
  return {
    description,
    inputSchema: z.toJSONSchema(schema),
    run: (ledger: MockLedger, input: unknown, turn: Turn) => run(ledger, schema.parse(input), turn),
  };
}

function confirmation(confirmed: boolean, turn: Turn): Confirmation {
  if (!turn.direct) throw new Error("Continue in a private 1:1 chat.");
  if (!turn.id || turn.reply === undefined) throw new Error("The current private message could not be verified.");
  return {
    confirmed, turn: turn.id,
    reply: turn.reply.replace(/^\[Message; message_id=[^\]\n]+\][ \t]*\n/, ""),
  };
}

export const tools = {
  get_group: define("Read or set up this conversation's mock group roster.", z.strictObject({
    name: name.optional(), members: z.array(name).min(2).max(30).optional(),
  }), (ledger, input) => ledger.getGroup(input.name, input.members)),
  get_balances: define("Read the mock fund, Santa pool, payment records and net trip balances in USD cents.",
    z.strictObject({}), (ledger) => ledger.getBalances()),
  split_expense: define("Record an equal split of an expense already paid. Include the payer in participants if they share the cost.",
    z.strictObject({ description: name, paidBy: name, amountCents: cents, participants: z.array(name).min(1).max(30) }),
    (ledger, input) => ledger.splitExpense(input.description, input.paidBy, input.amountCents, input.participants)),
  draw_secret_santa: define("Draw and store private Secret Santa assignments. Returns the budget and count, not the pairings.",
    z.strictObject({ budgetCents: cents }), (ledger, input) => {
      const draw = ledger.drawSecretSanta(input.budgetCents);
      return { mock: true, budgetCents: draw.budgetCents, participantCount: draw.assignments.length };
    }),
  record_contribution: define("Preview or record a mock contribution in a private chat.", z.strictObject({ ...payment, pool }),
    (ledger, { confirmed, ...input }, turn) => ledger.payment({ kind: "contribution", ...input }, confirmation(confirmed, turn))),
  request_payment: define("Preview or record a mock request in a private chat. A request sends nothing and adds no cash. Set collect: true only to simulate collecting the amount into the Secret Santa pool.",
    z.strictObject({ ...payment, pool, collect: z.boolean().optional() }),
    (ledger, { confirmed, collect, ...input }, turn) => {
      if (collect && input.pool !== "santa") throw new Error("Mock collection is only available for the Secret Santa pool.");
      return ledger.payment({ kind: collect ? "contribution" : "request", ...input }, confirmation(confirmed, turn));
    }),
  send_payout: define("Preview or record a mock payout from the fund in a private chat.", z.strictObject(payment),
    (ledger, { confirmed, ...input }, turn) => ledger.payment({ kind: "payout", ...input }, confirmation(confirmed, turn))),
  purchase_gift: define("Preview or record a mock gift purchase from the Santa pool in a private chat. No order is placed.",
    z.strictObject({ ...payment, item: name }),
    (ledger, { confirmed, ...input }, turn) => ledger.payment({ kind: "gift", ...input }, confirmation(confirmed, turn))),
};

export type ToolName = keyof typeof tools;

export const localScenarioTools = {
  fund: ["get_group", "record_contribution", "get_balances", "request_payment", "send_payout"],
  trip: ["get_group", "split_expense", "get_balances", "request_payment"],
  santa: ["get_group", "draw_secret_santa", "request_payment", "purchase_gift"],
} as const satisfies Record<string, readonly ToolName[]>;
