import cors from "cors";
import express, { type Express, type Request } from "express";
import type { Database } from "./db/index.js";
import { createStripeWebhookRouter } from "./routes/stripe-webhook.js";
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
      integrations: {
        stripe: deps.stripe.isConfigured,
        keiki: deps.keiki.isConfigured,
        chain: deps.chain.isConfigured,
      },
    });
  });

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
