import crypto from "node:crypto";
import type { Request } from "express";
import type { AppConfig } from "./config.js";

const E164 = /^\+[1-9]\d{7,14}$/;

/** True for an E.164 phone number, the form Keiki uses to address a member's 1:1 chat. */
export function isPhoneNumber(value: string): boolean {
  return E164.test(value);
}

/** `outcome` is Keiki's per-conversation result: ran, queued or unavailable. */
export interface NoticeResult {
  delivered: boolean;
  status?: number;
  outcome?: string;
}

export interface KeikiService {
  readonly isConfigured: boolean;
  notifyAgent(conversationId: string, text: string): Promise<NoticeResult>;
  /** Texts `text` verbatim to `phone` from the agent's own line; replies reach the agent. */
  startConversation(phone: string, text: string): Promise<void>;
  /** Posts `text` verbatim into a Keiki conversation (needs messaging:write). */
  sendMessage(conversationId: string, text: string, idempotencyKey?: string): Promise<void>;
  verifyToolRequest(req: Request): boolean;
}

export class HttpKeikiService implements KeikiService {
  private readonly apiBaseUrl: string;
  private readonly apiKey?: string;
  private readonly agentId?: string;
  private readonly webhookSecret?: string;

  constructor(config: AppConfig) {
    this.apiBaseUrl = config.keikiApiBaseUrl;
    this.apiKey = config.keikiApiKey;
    this.agentId = config.keikiAgentId;
    this.webhookSecret = config.keikiWebhookSecret;
  }

  get isConfigured(): boolean {
    return Boolean(this.apiKey && this.agentId);
  }

  async notifyAgent(
    conversationId: string,
    text: string,
  ): Promise<NoticeResult> {
    if (!this.apiKey || !this.agentId) {
      return { delivered: false };
    }

    const url = `${this.apiBaseUrl}/api/v1/developer/agents/${encodeURIComponent(this.agentId)}/notice`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        phone: conversationId,
        text,
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Keiki notice failed (${res.status}): ${body}`);
    }

    const body = (await res.json().catch(() => null)) as { results?: Array<{ outcome?: string }> } | null;
    return { delivered: true, status: res.status, outcome: body?.results?.[0]?.outcome };
  }

  async startConversation(phone: string, text: string): Promise<void> {
    if (!this.apiKey || !this.agentId) throw new Error("Keiki is not configured.");
    const url = `${this.apiBaseUrl}/api/v1/developer/agents/${encodeURIComponent(this.agentId)}/conversations`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ phone, text }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Keiki start conversation failed (${res.status}): ${body}`);
    }
  }

  async sendMessage(conversationId: string, text: string, idempotencyKey?: string): Promise<void> {
    if (!this.apiKey) throw new Error("KEIKI_API_KEY is not configured.");
    const res = await fetch(`${this.apiBaseUrl}/api/v1/developer/messaging/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify({ target: { conversationId }, text }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Keiki message failed (${res.status}): ${body}`);
    }
  }

  verifyToolRequest(req: Request): boolean {
    // If no secret is configured, allow local/dev requests
    if (!this.webhookSecret) return true;

    const secretBuf = Buffer.from(this.webhookSecret, "utf8");

    // 1. Direct shared secret via x-keiki-secret or Bearer token
    const headerSecret =
      req.header("x-keiki-secret") ??
      req.header("authorization")?.replace(/^Bearer\s+/i, "");
    if (headerSecret) {
      const candidate = Buffer.from(headerSecret, "utf8");
      if (
        candidate.length === secretBuf.length &&
        crypto.timingSafeEqual(candidate, secretBuf)
      ) {
        return true;
      }
    }

    // 2. HMAC-SHA256 signature over raw body via x-keiki-signature
    const signature = req.header("x-keiki-signature");
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (signature && rawBody) {
      const expected = crypto
        .createHmac("sha256", this.webhookSecret)
        .update(rawBody)
        .digest("hex");
      const normalized = signature.replace(/^sha256=/i, "");
      const sigBuf = Buffer.from(normalized, "utf8");
      const expBuf = Buffer.from(expected, "utf8");
      if (sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
        return true;
      }
    }

    return false;
  }
}
