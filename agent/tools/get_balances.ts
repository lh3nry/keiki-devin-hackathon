import { defineTool } from "eve/tools";
import { z } from "zod";
import { withLedger } from "../lib/ledger.ts";

export default defineTool({
  description: "Read mock group and Secret Santa cash, recorded actions, and net trip balances in USD cents. Negative trip balances owe money; positive balances are owed money.",
  inputSchema: z.object({}),
  execute() {
    return withLedger((ledger) => ledger.getBalances());
  },
});
