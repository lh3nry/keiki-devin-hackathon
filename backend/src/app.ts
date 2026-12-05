import cors from "cors";
import express, { type Express, type Request } from "express";
import type { Database } from "./db/index.js";
import { buildOpenApiSpec } from "./routes/openapi.js";
import { createStripeWebhookRouter } from "./routes/stripe-webhook.js";
import { createKeikiEventsRouter } from "./routes/keiki-events.js";
import { createToolsRouter } from "./routes/tools.js";
import type { ChainClient } from "./services/chain.js";
import type { AppConfig } from "./services/config.js";
import type { KeikiService } from "./services/keiki.js";
import type { StripeService } from "./services/stripe.js";

export interface AppDependencies {
  config: AppConfig;
  db: Database;
  chain: ChainClient;
  stripe: StripeService;
  keiki: KeikiService;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(cors());

  // Stripe webhook MUST receive the raw Buffer body for signature verification
  app.use(
    "/stripe/webhook",
    express.raw({ type: "application/json" }),
    createStripeWebhookRouter({
      db: deps.db,
      stripe: deps.stripe,
      keiki: deps.keiki,
    }),
  );

  // JSON body parser for all other routes, preserving rawBody for Keiki HMAC verification
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "group-fund-backend",
      db: deps.db.driver,
      chain_mode: deps.chain.mode,
      stripe_mode: deps.stripe.mode,
      integrations: {
        stripe: deps.stripe.isConfigured,
        keiki: deps.keiki.isConfigured,
        chain: deps.chain.isConfigured,
      },
    });
  });

  app.get("/openapi.json", (_req, res) => {
    res.json(buildOpenApiSpec(deps.config.publicBaseUrl));
  });

  app.get("/pay/:requestId", async (req, res) => {
    try {
      const record = await deps.db.getPaymentRequestById(req.params.requestId);
      if (!record) {
        res.status(404).type("html").send(payPage("Link not found", "Ask the fund agent for a new payment link."));
        return;
      }
      if (record.status !== "pending") {
        res.status(410).type("html").send(payPage("Link no longer active", `This payment link is ${record.status}. Ask the fund agent for a new one.`));
        return;
      }
      res.redirect(302, record.checkoutUrl);
    } catch (err) {
      res.status(500).type("html").send(payPage("Something went wrong", (err as Error).message));
    }
  });

  app.get("/stripe/success", (_req, res) => {
    res
      .status(200)
      .type("html")
      .send(
        "<!doctype html><html><body style='font-family:sans-serif;max-width:480px;margin:64px auto;text-align:center'><h1>Contribution received</h1><p>Your test-mode payment succeeded. You can return to the group chat — the fund agent will confirm once allocated.</p></body></html>",
      );
  });

  app.get("/stripe/cancel", (_req, res) => {
    res
      .status(200)
      .type("html")
      .send(
        "<!doctype html><html><body style='font-family:sans-serif;max-width:480px;margin:64px auto;text-align:center'><h1>Payment cancelled</h1><p>No charge was made. Return to the group chat if you want a new link.</p></body></html>",
      );
  });

  app.use("/keiki/events", createKeikiEventsRouter({ config: deps.config, db: deps.db }));

  app.use(
    "/tools",
    createToolsRouter({
      config: deps.config,
      db: deps.db,
      chain: deps.chain,
      stripe: deps.stripe,
      keiki: deps.keiki,
    }),
  );

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  return app;
}

function payPage(title: string, body: string): string {
  const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html><body style='font-family:sans-serif;max-width:480px;margin:64px auto;text-align:center'><h1>${esc(title)}</h1><p>${esc(body)}</p></body></html>`;
}
