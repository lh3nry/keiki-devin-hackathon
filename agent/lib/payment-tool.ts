import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { withLedger, pools, type Payment } from "./ledger.ts";

export const name = z.string().trim().min(1).max(80);
export const cents = z.number().int().min(1).max(100_000_000);
export const pool = z.enum(pools);
export const paymentFields = {
  person: name,
  amountCents: cents,
  confirmed: z.boolean().describe("False to preview; true only after a person explicitly confirms the preview in a later thread message."),
};

export function applyPayment(ctx: ToolContext, payment: Payment, confirmed: boolean) {
  const latest = [...ctx.messages].reverse().find((message) => message.role === "user");
  const content = latest?.content;
  const text = typeof content === "string" ? content : content?.length === 1 && content[0].type === "text" ? content[0].text : "";
  const reply = text.replace(/^\[Message; message_id=[^\]\n]+\][ \t]*\n/, "");
  return withLedger((ledger) => ledger.payment(payment, { confirmed, turn: ctx.session.turn.id, reply }));
}
