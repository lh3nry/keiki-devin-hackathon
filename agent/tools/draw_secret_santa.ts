import { defineTool } from "eve/tools";
import { z } from "zod";
import { withLedger } from "../lib/ledger.ts";
import { cents } from "../lib/payment-tool.ts";

export default defineTool({
  description: "Draw Secret Santa assignments for the thread's roster and set a per-recipient budget in USD cents. Keep assignments out of shared chat.",
  inputSchema: z.object({ budgetCents: cents }),
  execute({ budgetCents }) {
    return withLedger((ledger) => ledger.drawSecretSanta(budgetCents));
  },
});
