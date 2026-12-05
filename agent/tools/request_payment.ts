import { defineTool } from "eve/tools";
import { z } from "zod";
import { applyPayment, paymentFields, pool } from "../lib/payment-tool.ts";

export default defineTool({
  description: "Record a mock payment request to a member for the fund or Secret Santa pool. This sends no message and does not add cash. Preview with confirmed false, then execute only after explicit confirmation in the thread.",
  inputSchema: z.object({ ...paymentFields, pool }),
  execute({ confirmed, ...payment }, ctx) {
    return applyPayment(ctx, { kind: "request", ...payment }, confirmed);
  },
});
