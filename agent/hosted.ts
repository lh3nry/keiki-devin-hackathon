import { readFileSync } from "node:fs";
import { tools, type ToolName } from "../backend/tools.ts";

export const agents = {
  fund: {
    id: "f24e7c1d-88e6-4eb8-892a-107644f72d01", name: "Group Fund",
    tools: ["get_group", "record_contribution", "get_balances", "request_payment", "send_payout"],
  },
  trip: { name: "Group Trip", tools: ["get_group", "split_expense", "get_balances", "request_payment"] },
  santa: { name: "Secret Santa", tools: ["get_group", "draw_secret_santa", "request_payment", "purchase_gift"] },
} as const satisfies Record<string, { id?: string; name: string; tools: readonly ToolName[] }>;

export type Scenario = keyof typeof agents;

export function hostedConfig(scenario: Scenario, origin: string) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new Error("Provide a public HTTPS origin.");
  const { name, tools: names } = agents[scenario];
  const prompt = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8").trim();
  return {
    name,
    harness: "flue" as const,
    features: { groupChats: true, groupReplyMode: "mention" as const },
    systemPrompt: [prompt("./instructions.md"), prompt(`./${scenario}.md`)].join("\n\n"),
    tools: names.map((name) => ({
      name, description: tools[name].description, inputSchema: tools[name].inputSchema,
      executionType: "webhook" as const, webhookUrl: `${url.origin}/tools/${name}`,
    })),
  };
}
