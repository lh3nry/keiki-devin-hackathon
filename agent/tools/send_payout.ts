import { defineTool } from "eve/tools";
import { z } from "zod";
import { applyPayment, paymentFields } from "../lib/payment-tool.ts";

export default defineTool({
  description: "Record a mock payout from the group fund to a member. Preview with confirmed false, then execute only after explicit confirmation in the thread.",
  inputSchema: z.object({ ...paymentFields }),
  execute({ confirmed, ...payment }, ctx) {
    return applyPayment(ctx, { kind: "payout", ...payment }, confirmed);
  },
});
