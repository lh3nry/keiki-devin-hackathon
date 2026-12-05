import { defineTool } from "eve/tools";
import { z } from "zod";
import { applyPayment, paymentFields, pool } from "../lib/payment-tool.ts";

export default defineTool({
  description: "Record money contributed by a member to the mock fund or Secret Santa pool. Preview with confirmed false, then execute only after explicit confirmation in the thread.",
  inputSchema: z.object({ ...paymentFields, pool }),
  execute({ confirmed, ...payment }, ctx) {
    return applyPayment(ctx, { kind: "contribution", ...payment }, confirmed);
  },
});
