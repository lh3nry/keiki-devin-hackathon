import crypto from "node:crypto";
import { Router, type Request } from "express";
import type { Database } from "../db/index.js";
import type { AppConfig } from "../services/config.js";

export interface KeikiEventsRouterDeps {
  config: AppConfig;
  db: Database;
}

const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Verifies `Keiki-Signature: t=<unix>,v1=<hmac>[,v1=…]`, HMAC-SHA256 over `<t>.<raw body>`. */
export function verifyKeikiEventSignature(
  header: string | undefined,
  rawBody: Buffer | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!header || !rawBody) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const timestamp = parts.find(([k]) => k === "t")?.[1];
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!timestamp || Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }
  const expected = Buffer.from(
    crypto.createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex"),
  );
  return signatures.some((sig) => {
    const candidate = Buffer.from(sig);
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  });
}

interface ParticipantEvent {
  type?: string;
  conversationId?: string;
  participant?: string;
  isSelf?: boolean;
}

/** Keiki event webhooks: records which group each person is in from participant_joined events. */
export function createKeikiEventsRouter({ config, db }: KeikiEventsRouterDeps): Router {
  const router = Router();

  router.post("/", async (req, res, next) => {
    try {
      if (!config.keikiEventsSecret) {
        res.status(503).json({ error: "KEIKI_EVENTS_SECRET is not configured." });
        return;
      }
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
      if (!verifyKeikiEventSignature(req.header("keiki-signature"), rawBody, config.keikiEventsSecret)) {
        res.status(401).json({ error: "Invalid Keiki event signature." });
        return;
      }

      const event = (req.body ?? {}) as ParticipantEvent;
      if (
        event.type === "keiki.conversation.participant_joined" &&
        !event.isSelf &&
        event.participant &&
        event.conversationId
      ) {
        await db.upsertMember({ keikiSenderId: event.participant, conversationId: event.conversationId });
      } else if (
        event.type === "keiki.conversation.participant_left" &&
        !event.isSelf &&
        event.participant &&
        event.conversationId
      ) {
        const member = await db.getMemberByKeikiSenderId(event.participant, event.conversationId);
        if (member) await db.updateMember(member.id, { leftGroupAt: new Date().toISOString() });
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
