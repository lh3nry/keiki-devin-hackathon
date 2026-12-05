import { readFileSync } from "node:fs";
import { z } from "zod";

const name = z.string().trim().min(1).max(80);
const cents = z.number().int().positive();
const confirmed = z.boolean().optional()
  .describe("False to preview; true only after a later confirmation in the same private chat.");

const tools = {
  get_group: {
    description: "Read or set the mock group roster.",
    schema: z.strictObject({ name: name.optional(), members: z.array(name).min(2).max(30).optional() }),
  },
  get_balances: {
    description: "Read the mock balances and payment records.",
    schema: z.strictObject({}),
  },
  get_fund_state: {
    description: "Read the simulated investment fund state without harvesting.",
    schema: z.strictObject({}),
  },
  create_contribution_link: {
    description: "Create a mock checkout link for the current payer after private confirmation. Does not record a payment.",
    schema: z.strictObject({ amount_cents: cents }),
  },
  request_payment: {
    description: "Preview a mock payment request or create its checkout link after private confirmation.",
    schema: z.strictObject({
      person: name, amountCents: cents, pool: z.enum(["fund", "trip", "santa"]).optional(),
      collect: z.boolean().optional(), confirmed,
    }),
  },
  send_payout: {
    description: "Preview or record a mock payout from the fund in a private chat.",
    schema: z.strictObject({ person: name, amount_cents: cents, confirmed }),
  },
  split_expense: {
    description: "Record an equal split of an expense already paid. Include the payer if they share the cost.",
    schema: z.strictObject({
      description: name, paidBy: name, amountCents: cents, participants: z.array(name).min(1).max(30),
    }),
  },
  draw_secret_santa: {
    description: "Draw private Secret Santa assignments, returning the budget and participant count only.",
    schema: z.strictObject({ budgetCents: cents }),
  },
  purchase_gift: {
    description: "Preview or record a mock gift purchase in a private chat. No order is placed.",
    schema: z.strictObject({ person: name, item: name, amountCents: cents, confirmed }),
  },
};

export const agents = {
  fund: {
    id: "58766042-29ce-4c59-90fd-110eca697036", name: "Group Fund",
    tools: ["get_group", "get_balances", "get_fund_state", "create_contribution_link", "request_payment", "send_payout"],
  },
  trip: {
    id: "21f70e06-a25a-4210-a3af-83d796007c56", name: "Group Trip",
    tools: ["get_group", "split_expense", "get_balances", "request_payment"],
  },
  santa: {
    id: "1a3c42e3-0600-4d56-9ba4-6c0528b42538", name: "Secret Santa",
    tools: ["get_group", "draw_secret_santa", "request_payment", "purchase_gift", "get_balances"],
  },
} as const satisfies Record<string, { id: string; name: string; tools: readonly (keyof typeof tools)[] }>;

export type Scenario = keyof typeof agents;

const tripSearchBudget = { maxSteps: 20, subagentMaxSteps: 12 };

export function hostedConfig(scenario: Scenario, origin: string) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new Error("Provide a public HTTPS origin.");
  const { name, tools: names } = agents[scenario];
  const prompt = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8").trim();
  return {
    name,
    harness: "flue" as const,
    ...(scenario === "trip" ? { maxSteps: tripSearchBudget.maxSteps } : {}),
    features: {
      groupChats: true,
      groupReplyMode: "mention" as const,
      ...(scenario === "trip" ? { subagentMaxSteps: tripSearchBudget.subagentMaxSteps } : {}),
    },
    systemPrompt: [prompt("./instructions.md"), prompt(`./${scenario}.md`)].join("\n\n"),
    tools: names.map((name) => ({
      name, description: tools[name].description, inputSchema: z.toJSONSchema(tools[name].schema),
      executionType: "webhook" as const, webhookUrl: `${url.origin}/tools/${name}`,
    })),
  };
}
