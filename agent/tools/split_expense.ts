import { defineTool } from "eve/tools";
import { z } from "zod";
import { withLedger } from "../lib/ledger.ts";
import { cents, name } from "../lib/payment-tool.ts";

export default defineTool({
  description: "Record an equal split of a trip expense already paid by a member. Include the payer in participants if they share the cost. This does not move money.",
  inputSchema: z.object({ description: name, paidBy: name, amountCents: cents, participants: z.array(name).min(1).max(30) }),
  execute({ description, paidBy, amountCents, participants }) {
    return withLedger((ledger) => ledger.splitExpense(description, paidBy, amountCents, participants));
  },
});
