import { defineTool } from "eve/tools";
import { z } from "zod";
import { withLedger } from "../lib/ledger.ts";
import { name } from "../lib/payment-tool.ts";

export default defineTool({
  description: "Read this thread's mock group. On first use, pass the group's stated name and roster; omit them only for the default demo roster.",
  inputSchema: z.object({ name: name.optional(), members: z.array(name).min(2).max(30).optional() }),
  execute({ name, members }) {
    return withLedger((ledger) => ledger.getGroup(name, members));
  },
});
