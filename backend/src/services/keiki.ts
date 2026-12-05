import crypto from "node:crypto";
import type { Request } from "express";
import type { AppConfig } from "./config.js";

export interface KeikiService {
  readonly isConfigured: boolean;
  notifyAgent(
    conversationId: string,
    text: string,
    agentId?: string,
  ): Promise<{ delivered: boolean; status?: number; agentId?: string }>;
  verifyToolRequest(req: Request): boolean;
}

export class HttpKeikiService implements KeikiService {
  private readonly apiBaseUrl: string;
  private readonly apiKey?: string;
  private readonly agentId?: string;
  private readonly webhookSecret?: string;
  private readonly requireAuth: boolean;

  constructor(config: AppConfig) {
    this.apiBaseUrl = config.keikiApiBaseUrl;
    this.apiKey = config.keikiApiKey;
    this.agentId = config.keikiAgentId;
    this.webhookSecret = config.keikiWebhookSecret;
    this.requireAuth = config.nodeEnv === "production" || config.chainMode === "live";
  }

  get isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async notifyAgent(
    conversationId: string,
    text: string,
    agentId?: string,
  ): Promise<{ delivered: boolean; status?: number; agentId?: string }> {
    const targetAgentId = agentId || this.agentId;
    if (!this.apiKey || !targetAgentId) {
      return { delivered: false };
    }

    const url = `${this.apiBaseUrl}/api/v1/developer/agents/${encodeURIComponent(targetAgentId)}/notice`;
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

    return { delivered: true, status: res.status, agentId: targetAgentId };
  }

  verifyToolRequest(req: Request): boolean {
    // Allow unauthenticated requests only in local/dev mock mode when no webhook secret is configured
    if (!this.webhookSecret && !this.requireAuth) return true;

    // 1. Direct shared secret via x-keiki-secret or Bearer token
    if (this.webhookSecret) {
      const secretBuf = Buffer.from(this.webhookSecret, "utf8");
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
    }

    // 2. Keiki API key header (x-orchid-api-key) when KEIKI_API_KEY is configured
    const orchidKey = req.header("x-orchid-api-key");
    if (orchidKey && this.apiKey) {
      const candidate = Buffer.from(orchidKey, "utf8");
      const expectedKey = Buffer.from(this.apiKey, "utf8");
      if (
        candidate.length === expectedKey.length &&
        crypto.timingSafeEqual(candidate, expectedKey)
      ) {
        return true;
      }
    }

    // 3. HMAC-SHA256 signature via x-keiki-signature (timestamped `${ts}.${rawBody}` or rawBody)
    if (!this.webhookSecret) return false;
    const signature = req.header("x-keiki-signature");
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (signature && rawBody) {
      const normalized = signature.replace(/^sha256=/i, "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(normalized)) {
        return false;
      }
      const sigBuf = Buffer.from(normalized, "utf8");

      const timestamp = req.header("x-keiki-timestamp");
      if (timestamp !== undefined) {
        if (
          !/^\d{10}$/.test(timestamp) ||
          Math.abs(Date.now() / 1000 - Number(timestamp)) > 300
        ) {
          return false;
        }
        const expected = crypto
          .createHmac("sha256", this.webhookSecret)
          .update(`${timestamp}.`)
          .update(rawBody)
          .digest("hex");
        const expBuf = Buffer.from(expected, "utf8");
        return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
      }

      const expected = crypto
        .createHmac("sha256", this.webhookSecret)
        .update(rawBody)
        .digest("hex");
      const expBuf = Buffer.from(expected, "utf8");
      if (sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
        return true;
      }
    }

    return false;
  }
}
