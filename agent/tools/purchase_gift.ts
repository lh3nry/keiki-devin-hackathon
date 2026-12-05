import { defineTool } from "eve/tools";
import { z } from "zod";
import { applyPayment, paymentFields, name } from "../lib/payment-tool.ts";

export default defineTool({
  description: "Record a mock gift purchase for a Secret Santa recipient, funded by the Santa pool. No order is placed. Preview with confirmed false, then execute only after explicit confirmation in the thread.",
  inputSchema: z.object({ ...paymentFields, item: name }),
  execute({ confirmed, ...payment }, ctx) {
    return applyPayment(ctx, { kind: "gift", ...payment }, confirmed);
  },
});
