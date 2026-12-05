import crypto from "node:crypto";
import type { Request } from "express";
import type { AppConfig } from "./config.js";

export type NoticeOutcome = "ran" | "queued" | "unavailable";

export interface NoticeResult {
  delivered: boolean;
  status?: number;
  /** Per-conversation outcome reported by Keiki when the notice names one conversation. */
  outcome?: NoticeOutcome;
  error?: string;
}

export interface KeikiService {
  readonly isConfigured: boolean;
  notifyAgent(conversationId: string, text: string, agentId?: string): Promise<NoticeResult>;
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
    agentId = this.agentId,
  ): Promise<NoticeResult> {
    if (!this.apiKey || !agentId) {
      return { delivered: false };
    }

    const url = `${this.apiBaseUrl}/api/v1/developer/agents/${encodeURIComponent(agentId)}/notice`;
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

    const body = (await res.json().catch(() => ({}))) as {
      results?: Array<{ outcome?: NoticeOutcome; error?: string }>;
    };
    const result = body.results?.[0];
    return { delivered: true, status: res.status, outcome: result?.outcome, error: result?.error };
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
