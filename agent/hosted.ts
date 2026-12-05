import { readFileSync } from "node:fs";
import { tools, type ToolName } from "../backend/tools.ts";

export const agents = {
  fund: {
    id: "58766042-29ce-4c59-90fd-110eca697036", name: "Group Fund",
    tools: ["get_group", "record_contribution", "get_balances", "request_payment", "send_payout"],
  },
  trip: {
    id: "21f70e06-a25a-4210-a3af-83d796007c56", name: "Group Trip",
    tools: ["get_group", "split_expense", "get_balances", "request_payment"],
  },
  santa: {
    id: "1a3c42e3-0600-4d56-9ba4-6c0528b42538", name: "Secret Santa",
    tools: ["get_group", "draw_secret_santa", "request_payment", "purchase_gift"],
  },
} as const satisfies Record<string, { id: string; name: string; tools: readonly ToolName[] }>;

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
      name, description: tools[name].description, inputSchema: tools[name].inputSchema,
      executionType: "webhook" as const, webhookUrl: `${url.origin}/tools/${name}`,
    })),
  };
}
