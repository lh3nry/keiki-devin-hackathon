import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config();
// Also load repo-root .env if present (without overriding already-set vars)
dotenv.config({ path: path.resolve(process.cwd(), "../.env"), override: false });

export interface TokenDeployment {
  symbol: string;
  address: `0x${string}`;
  decimals: number;
  vault: `0x${string}`;
  aprBps?: number;
}

export interface DeploymentAddresses {
  chainId: number;
  fundVault: `0x${string}`;
  yieldDistributor: `0x${string}`;
  tokens: TokenDeployment[];
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  publicBaseUrl: string;
  dbDriver: string;
  dbFilePath: string;
  stripeMode: "live" | "mock";
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  stripeSuccessUrl: string;
  stripeCancelUrl: string;
  minContributionCents: number;
  maxContributionCents: number;
  keikiApiBaseUrl: string;
  keikiApiKey?: string;
  keikiAgentId?: string;
  keikiWebhookSecret?: string;
  keikiEventsSecret?: string;
  /** Log incoming /tools requests (secrets redacted). On unless LOG_TOOL_REQUESTS=false. */
  logToolRequests?: boolean;
  adminSenderIds: Set<string>;
  /** Maps another identity of a sender (e.g. Apple ID email over SMS) to their group sender id. */
  senderAliases: Record<string, string>;
  /** Keiki agent id → the one group conversation (imsg:chat:…) that agent's 1:1 relays go to. */
  scenarioGroups: Record<string, string>;
  chainMode: "live" | "mock";
  sepoliaRpcUrl: string;
  relayerPrivateKey?: `0x${string}`;
  explorerTxBaseUrl: string;
  deployments?: DeploymentAddresses;
  proposalThresholdBps: number;
  proposalDeadlineHours: number;
  maxWeightShiftBps: number;
}

function loadDeployments(deploymentsPath: string): DeploymentAddresses | undefined {
  const resolved = path.resolve(process.cwd(), deploymentsPath);
  if (fs.existsSync(resolved)) {
    const raw = JSON.parse(fs.readFileSync(resolved, "utf8")) as {
      chainId?: number;
      fundVault?: { address?: string };
      yieldDistributor?: string;
      tokens?: Record<
        string,
        { address?: string; decimals?: number; vault?: string; aprBps?: number }
      >;
    };
    if (raw.fundVault?.address && raw.yieldDistributor && raw.tokens) {
      const tokens: TokenDeployment[] = Object.entries(raw.tokens)
        .filter(([, t]) => Boolean(t.address && t.vault))
        .map(([symbol, t]) => ({
          symbol,
          address: t.address as `0x${string}`,
          decimals: t.decimals ?? 6,
          vault: t.vault as `0x${string}`,
          aprBps: t.aprBps,
        }));
      return {
        chainId: raw.chainId ?? 11155111,
        fundVault: raw.fundVault.address as `0x${string}`,
        yieldDistributor: raw.yieldDistributor as `0x${string}`,
        tokens,
      };
    }
  }

  // Fallback to explicit environment variables (useful on Render where contracts/ may not be present)
  if (
    process.env.FUND_VAULT_ADDRESS &&
    process.env.YIELD_DISTRIBUTOR_ADDRESS &&
    process.env.USDC_ADDRESS &&
    process.env.USDC_VAULT_ADDRESS
  ) {
    const tokens: TokenDeployment[] = [
      {
        symbol: "USDC",
        address: process.env.USDC_ADDRESS as `0x${string}`,
        decimals: 6,
        vault: process.env.USDC_VAULT_ADDRESS as `0x${string}`,
      },
    ];
    if (process.env.USDT_ADDRESS && process.env.USDT_VAULT_ADDRESS) {
      tokens.push({
        symbol: "USDT",
        address: process.env.USDT_ADDRESS as `0x${string}`,
        decimals: 6,
        vault: process.env.USDT_VAULT_ADDRESS as `0x${string}`,
      });
    }
    if (process.env.USDS_ADDRESS && process.env.USDS_VAULT_ADDRESS) {
      tokens.push({
        symbol: "USDS",
        address: process.env.USDS_ADDRESS as `0x${string}`,
        decimals: 18,
        vault: process.env.USDS_VAULT_ADDRESS as `0x${string}`,
      });
    }
    return {
      chainId: Number(process.env.CHAIN_ID ?? 11155111),
      fundVault: process.env.FUND_VAULT_ADDRESS as `0x${string}`,
      yieldDistributor: process.env.YIELD_DISTRIBUTOR_ADDRESS as `0x${string}`,
      tokens,
    };
  }

  return undefined;
}

function normalizePrivateKey(raw?: string): `0x${string}` | undefined {
  if (!raw || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  return (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as `0x${string}`;
}

export function loadConfig(): AppConfig {
  const deploymentsPath = process.env.DEPLOYMENTS_PATH ?? "../contracts/deployments/sepolia.json";
  const adminSenderIds = new Set(
    (process.env.ADMIN_SENDER_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const rawChainMode = (process.env.CHAIN_MODE ?? "live").toLowerCase();
  const chainMode: "live" | "mock" = rawChainMode === "mock" ? "mock" : "live";

  const rawStripeMode = (process.env.STRIPE_MODE ?? "live").toLowerCase();
  const stripeMode: "live" | "mock" = rawStripeMode === "mock" ? "mock" : "live";

  const port = Number(process.env.PORT ?? 3000);
  const publicBaseUrl = (process.env.PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(
    /\/+$/,
    "",
  );

  return {
    port,
    nodeEnv: process.env.NODE_ENV ?? "development",
    publicBaseUrl,
    dbDriver: process.env.DB_DRIVER ?? "json",
    dbFilePath: process.env.DB_FILE_PATH ?? "./data/db.json",
    stripeMode,
    stripeSecretKey: process.env.STRIPE_SECRET_KEY || undefined,
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || undefined,
    stripeSuccessUrl:
      process.env.STRIPE_SUCCESS_URL ||
      `${publicBaseUrl}/stripe/success?session_id={CHECKOUT_SESSION_ID}`,
    stripeCancelUrl: process.env.STRIPE_CANCEL_URL || `${publicBaseUrl}/stripe/cancel`,
    minContributionCents: Number(process.env.MIN_CONTRIBUTION_CENTS ?? 100),
    maxContributionCents: Number(process.env.MAX_CONTRIBUTION_CENTS ?? 1_000_000),
    keikiApiBaseUrl: (process.env.KEIKI_API_BASE_URL || "https://onkeiki.com").replace(/\/+$/, ""),
    keikiApiKey: process.env.KEIKI_API_KEY || undefined,
    keikiAgentId: process.env.KEIKI_AGENT_ID || undefined,
    keikiWebhookSecret: process.env.KEIKI_WEBHOOK_SECRET || undefined,
    keikiEventsSecret: process.env.KEIKI_EVENTS_SECRET || undefined,
    logToolRequests: process.env.LOG_TOOL_REQUESTS !== "false",
    adminSenderIds,
    senderAliases: JSON.parse(process.env.KEIKI_SENDER_ALIASES || "{}") as Record<string, string>,
    scenarioGroups: JSON.parse(process.env.KEIKI_SCENARIO_GROUPS || "{}") as Record<string, string>,
    chainMode,
    sepoliaRpcUrl: process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com",
    relayerPrivateKey: normalizePrivateKey(process.env.RELAYER_PRIVATE_KEY),
    explorerTxBaseUrl: process.env.EXPLORER_TX_BASE_URL ?? "https://sepolia.etherscan.io/tx/",
    deployments: loadDeployments(deploymentsPath),
    proposalThresholdBps: Number(process.env.PROPOSAL_THRESHOLD_BPS ?? 5100),
    proposalDeadlineHours: Number(process.env.PROPOSAL_DEADLINE_HOURS ?? 24),
    maxWeightShiftBps: Number(process.env.MAX_WEIGHT_SHIFT_BPS ?? 5000),
  };
}
