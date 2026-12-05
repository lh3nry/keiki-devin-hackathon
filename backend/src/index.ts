import { createApp } from "./app.js";
import { createDatabase } from "./db/index.js";
import { createChainClient } from "./services/chain.js";
import { loadConfig } from "./services/config.js";
import { HttpKeikiService } from "./services/keiki.js";
import { createStripeService } from "./services/stripe.js";

async function main() {
  const config = loadConfig();
  const db = createDatabase({
    driver: config.dbDriver,
    filePath: config.dbFilePath,
  });
  await db.init();

  const chain = createChainClient(config);
  const stripe = createStripeService(config);
  const keiki = new HttpKeikiService(config);

  const app = createApp({ config, db, chain, stripe, keiki });

  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(
      `[backend] listening on http://0.0.0.0:${config.port} (db=${db.driver}, chain=${chain.mode})`,
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[backend] received ${signal}, shutting down...`);
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[backend] fatal startup error:", err);
  process.exit(1);
});
