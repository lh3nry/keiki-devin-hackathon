import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import type { AppConfig, DeploymentAddresses } from "./config.js";

export interface StrategyPosition {
  symbol: string;
  asset: string;
  vault: string;
  decimals: number;
  weightBps: number;
  aprBps: number;
  simulatedAprPercent: number;
  assetsRaw: string;
  valueMicroUsdc: string;
  pendingYieldRaw: string;
}

export interface VaultState {
  chainId: number;
  fundVault: string;
  totalValueMicroUsdc: string;
  strategies: StrategyPosition[];
}

export interface ChainMutationResult {
  txHash: string;
  valueBeforeMicroUsdc: string;
  valueAfterMicroUsdc: string;
}

export interface ChainWithdrawResult extends ChainMutationResult {
  amountOutMicroUsdc: string;
}

export interface ChainClient {
  readonly isConfigured: boolean;
  readonly mode: "live" | "mock";
  getVaultState(): Promise<VaultState>;
  mintAndDeposit(amountMicroUsdc: bigint): Promise<ChainMutationResult>;
  withdraw(
    amountMicroUsdc: bigint,
    to?: `0x${string}`,
    minOutMicroUsdc?: bigint,
  ): Promise<ChainWithdrawResult>;
  harvest(): Promise<ChainMutationResult>;
  rebalanceToWeights(targetWeightsBps: Record<string, number>): Promise<ChainMutationResult>;
  setMockApr(symbolOrVault: string, aprBps: number): Promise<{ txHash: string; vault: string; aprBps: number }>;
}

/**
 * A chain write that failed. `uncertain` is true when the tx was broadcast but its outcome is unknown
 * (e.g. the receipt wait timed out), so the caller must not assume it did not land.
 */
export class ChainTxError extends Error {
  constructor(
    message: string,
    readonly txHash?: Hex,
    readonly uncertain = false,
  ) {
    super(message);
    this.name = "ChainTxError";
  }
}

const ERC20_MINTABLE_ABI = parseAbi([
  "function mint(address to, uint256 amount) external",
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function allowance(address owner, address spender) external view returns (uint256)",
  "function balanceOf(address account) external view returns (uint256)",
]);

const FUND_VAULT_ABI = parseAbi([
  "function totalValue() external view returns (uint256)",
  "function allocations() external view returns ((address vault, address asset, int128 coinIndex, uint16 weightBps, uint8 decimals)[])",
  "function positions() external view returns (address[] vaults, uint256[] assets, uint256[] values)",
  "function deposit(uint256 amount) external returns (uint256 valueAfter)",
  "function withdraw(uint256 amount, address to, uint256 minOut) external returns (uint256 amountOut)",
  "function harvest() external returns (uint256 valueAfter)",
  "function setWeights(uint16[] weightsBps) external",
  "function rebalance() external",
  "event Deposited(address indexed from, uint256 amount, uint256 valueBefore, uint256 valueAfter)",
  "event Withdrawn(address indexed to, uint256 requested, uint256 amountOut, uint256 valueBefore, uint256 valueAfter)",
  "event Harvested(uint256 valueBefore, uint256 valueAfter)",
  "event Rebalanced(uint256 valueBefore, uint256 valueAfter)",
]);

const YIELD_DISTRIBUTOR_ABI = parseAbi([
  "function yieldOf(address vault) external view returns (uint16 aprBps, uint64 lastHarvest, bool active)",
  "function pendingYield(address vault) external view returns (uint256)",
  "function setApr(address vault, uint256 aprBps) external",
]);

export class ViemChainClient implements ChainClient {
  readonly mode = "live" as const;
  private readonly deployments?: DeploymentAddresses;
  private readonly rpcUrl: string;
  private readonly relayerPrivateKey?: Hex;

  constructor(config: AppConfig) {
    this.deployments = config.deployments;
    this.rpcUrl = config.sepoliaRpcUrl;
    this.relayerPrivateKey = config.relayerPrivateKey;
  }

  get isConfigured(): boolean {
    return Boolean(this.deployments && this.relayerPrivateKey);
  }

  private requireDeployments(): DeploymentAddresses {
    if (!this.deployments) {
      throw new Error(
        "Chain deployments not configured. Set DEPLOYMENTS_PATH or FUND_VAULT_ADDRESS/YIELD_DISTRIBUTOR_ADDRESS env vars.",
      );
    }
    return this.deployments;
  }

  /** Waits for `hash` and throws unless it succeeded; a failed wait is reported as uncertain. */
  private async waitForSuccess(hash: Hex, label: string) {
    let receipt;
    try {
      receipt = await this.getPublicClient().waitForTransactionReceipt({ hash });
    } catch (err) {
      throw new ChainTxError(`${label} tx ${hash} outcome unknown: ${(err as Error).message}`, hash, true);
    }
    if (receipt.status !== "success") {
      throw new ChainTxError(`${label} tx ${hash} reverted.`, hash);
    }
    return receipt;
  }

  private getPublicClient() {
    return createPublicClient({
      chain: sepolia,
      transport: http(this.rpcUrl),
    });
  }

  private getWalletClient() {
    if (!this.relayerPrivateKey) {
      throw new Error("RELAYER_PRIVATE_KEY is not configured.");
    }
    const account = privateKeyToAccount(this.relayerPrivateKey);
    return {
      account,
      client: createWalletClient({
        account,
        chain: sepolia,
        transport: http(this.rpcUrl),
      }),
    };
  }

  async getVaultState(): Promise<VaultState> {
    const dep = this.requireDeployments();
    const publicClient = this.getPublicClient();

    const [totalValue, allocations, positions] = await Promise.all([
      publicClient.readContract({
        address: dep.fundVault,
        abi: FUND_VAULT_ABI,
        functionName: "totalValue",
      }),
      publicClient.readContract({
        address: dep.fundVault,
        abi: FUND_VAULT_ABI,
        functionName: "allocations",
      }),
      publicClient.readContract({
        address: dep.fundVault,
        abi: FUND_VAULT_ABI,
        functionName: "positions",
      }),
    ]);

    const [, assets, values] = positions;
    const tokenByVault = new Map(dep.tokens.map((t) => [t.vault.toLowerCase(), t]));

    const strategies: StrategyPosition[] = await Promise.all(
      allocations.map(async (alloc, i) => {
        const meta = tokenByVault.get(alloc.vault.toLowerCase());
        const [yieldInfo, pendingYield] = await Promise.all([
          publicClient.readContract({
            address: dep.yieldDistributor,
            abi: YIELD_DISTRIBUTOR_ABI,
            functionName: "yieldOf",
            args: [alloc.vault],
          }),
          publicClient.readContract({
            address: dep.yieldDistributor,
            abi: YIELD_DISTRIBUTOR_ABI,
            functionName: "pendingYield",
            args: [alloc.vault],
          }),
        ]);

        const aprBps = Number(yieldInfo[0]);
        return {
          symbol: meta?.symbol ?? `VAULT_${i}`,
          asset: alloc.asset,
          vault: alloc.vault,
          decimals: Number(alloc.decimals),
          weightBps: Number(alloc.weightBps),
          aprBps,
          simulatedAprPercent: aprBps / 100,
          assetsRaw: (assets[i] ?? 0n).toString(),
          valueMicroUsdc: (values[i] ?? 0n).toString(),
          pendingYieldRaw: pendingYield.toString(),
        };
      }),
    );

    return {
      chainId: dep.chainId,
      fundVault: dep.fundVault,
      totalValueMicroUsdc: totalValue.toString(),
      strategies,
    };
  }

  async mintAndDeposit(amountMicroUsdc: bigint): Promise<ChainMutationResult> {
    const dep = this.requireDeployments();
    const usdc = dep.tokens.find((t) => t.symbol === "USDC") ?? dep.tokens[0];
    if (!usdc) throw new Error("No base asset (USDC) found in deployments.");

    const publicClient = this.getPublicClient();
    const { account, client: walletClient } = this.getWalletClient();

    // Until the deposit is sent nothing reaches the vault, so an unknown mint/approve outcome is safe to retry.
    try {
      const mintHash = await walletClient.writeContract({
        address: usdc.address,
        abi: ERC20_MINTABLE_ABI,
        functionName: "mint",
        args: [account.address, amountMicroUsdc],
      });
      await this.waitForSuccess(mintHash, "mint");

      const allowance = await publicClient.readContract({
        address: usdc.address,
        abi: ERC20_MINTABLE_ABI,
        functionName: "allowance",
        args: [account.address, dep.fundVault],
      });
      if (allowance < amountMicroUsdc) {
        const approveHash = await walletClient.writeContract({
          address: usdc.address,
          abi: ERC20_MINTABLE_ABI,
          functionName: "approve",
          args: [dep.fundVault, amountMicroUsdc],
        });
        await this.waitForSuccess(approveHash, "approve");
      }
    } catch (err) {
      if (err instanceof ChainTxError && err.uncertain) {
        throw new ChainTxError(`${err.message} No deposit was sent.`, err.txHash);
      }
      throw err;
    }

    const depositHash = await walletClient.writeContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "deposit",
      args: [amountMicroUsdc],
    });
    const receipt = await this.waitForSuccess(depositHash, "deposit");

    const logs = parseEventLogs({
      abi: FUND_VAULT_ABI,
      eventName: "Deposited",
      logs: receipt.logs,
    });
    const evt = logs[0]?.args;
    const valueAfter = evt?.valueAfter ?? (await publicClient.readContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "totalValue",
    }));
    const valueBefore = evt?.valueBefore ?? (valueAfter > amountMicroUsdc ? valueAfter - amountMicroUsdc : 0n);

    return {
      txHash: depositHash,
      valueBeforeMicroUsdc: valueBefore.toString(),
      valueAfterMicroUsdc: valueAfter.toString(),
    };
  }

  async harvest(): Promise<ChainMutationResult> {
    const dep = this.requireDeployments();
    const publicClient = this.getPublicClient();
    const { client: walletClient } = this.getWalletClient();

    const txHash = await walletClient.writeContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "harvest",
    });
    const receipt = await this.waitForSuccess(txHash, "harvest");

    const logs = parseEventLogs({
      abi: FUND_VAULT_ABI,
      eventName: "Harvested",
      logs: receipt.logs,
    });
    const evt = logs[0]?.args;
    const fallbackValue = await publicClient.readContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "totalValue",
    });

    return {
      txHash,
      valueBeforeMicroUsdc: (evt?.valueBefore ?? fallbackValue).toString(),
      valueAfterMicroUsdc: (evt?.valueAfter ?? fallbackValue).toString(),
    };
  }

  async rebalanceToWeights(
    targetWeightsBps: Record<string, number>,
  ): Promise<ChainMutationResult> {
    const dep = this.requireDeployments();
    const publicClient = this.getPublicClient();
    const { client: walletClient } = this.getWalletClient();

    const allocations = await publicClient.readContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "allocations",
    });
    const tokenByVault = new Map(dep.tokens.map((t) => [t.vault.toLowerCase(), t]));

    const orderedWeights: number[] = allocations.map((alloc) => {
      const meta = tokenByVault.get(alloc.vault.toLowerCase());
      if (!meta) throw new Error(`Unknown vault in FundVault allocations: ${alloc.vault}`);
      const w = targetWeightsBps[meta.symbol];
      if (w === undefined) {
        throw new Error(`Missing target weight for ${meta.symbol}`);
      }
      return w;
    });

    const setHash = await walletClient.writeContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "setWeights",
      args: [orderedWeights],
    });
    await this.waitForSuccess(setHash, "setWeights");

    const rebalanceHash = await walletClient.writeContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "rebalance",
    });
    const receipt = await this.waitForSuccess(rebalanceHash, "rebalance");

    const logs = parseEventLogs({
      abi: FUND_VAULT_ABI,
      eventName: "Rebalanced",
      logs: receipt.logs,
    });
    const evt = logs[0]?.args;
    const fallbackValue = await publicClient.readContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "totalValue",
    });

    return {
      txHash: rebalanceHash,
      valueBeforeMicroUsdc: (evt?.valueBefore ?? fallbackValue).toString(),
      valueAfterMicroUsdc: (evt?.valueAfter ?? fallbackValue).toString(),
    };
  }

  async setMockApr(
    symbolOrVault: string,
    aprBps: number,
  ): Promise<{ txHash: string; vault: string; aprBps: number }> {
    const dep = this.requireDeployments();
    const publicClient = this.getPublicClient();
    const { client: walletClient } = this.getWalletClient();

    let vaultAddress: Address | undefined;
    if (symbolOrVault.startsWith("0x")) {
      vaultAddress = symbolOrVault as Address;
    } else {
      const match = dep.tokens.find(
        (t) => t.symbol.toUpperCase() === symbolOrVault.toUpperCase(),
      );
      vaultAddress = match?.vault;
    }
    if (!vaultAddress) {
      throw new Error(`Unknown vault or token symbol: ${symbolOrVault}`);
    }

    const txHash = await walletClient.writeContract({
      address: dep.yieldDistributor,
      abi: YIELD_DISTRIBUTOR_ABI,
      functionName: "setApr",
      args: [vaultAddress, BigInt(aprBps)],
    });
    await this.waitForSuccess(txHash, "setApr");

    return { txHash, vault: vaultAddress, aprBps };
  }

  async withdraw(
    amountMicroUsdc: bigint,
    to?: `0x${string}`,
    minOutMicroUsdc?: bigint,
  ): Promise<ChainWithdrawResult> {
    if (!to) {
      throw new Error("Recipient wallet address (to) is required for live FundVault.withdraw.");
    }
    const dep = this.requireDeployments();
    const publicClient = this.getPublicClient();
    const { client: walletClient } = this.getWalletClient();
    const recipient = to;
    const minOut = minOutMicroUsdc ?? (amountMicroUsdc * 9900n) / 10_000n;

    const txHash = await walletClient.writeContract({
      address: dep.fundVault,
      abi: FUND_VAULT_ABI,
      functionName: "withdraw",
      args: [amountMicroUsdc, recipient, minOut],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") {
      throw new Error(`FundVault.withdraw transaction reverted (${txHash})`);
    }

    const logs = parseEventLogs({
      abi: FUND_VAULT_ABI,
      logs: receipt.logs,
      eventName: "Withdrawn",
    });
    const evt = logs[0];
    if (!evt) {
      throw new Error(`FundVault.withdraw succeeded without emitting Withdrawn event (${txHash})`);
    }
    return {
      txHash,
      amountOutMicroUsdc: evt.args.amountOut.toString(),
      valueBeforeMicroUsdc: evt.args.valueBefore.toString(),
      valueAfterMicroUsdc: evt.args.valueAfter.toString(),
    };
  }
}

/**
 * In-memory mock chain client for tests and local development without RPC/relayer keys.
 */
export class MockChainClient implements ChainClient {
  readonly isConfigured = true;
  readonly mode = "mock" as const;

  private totalValue = 0n;
  private txCounter = 0;
  private pendingYieldBonus = 0n;
  private swapFeeBps = 0;
  private strategies: StrategyPosition[] = [
    {
      symbol: "USDC",
      asset: "0x0000000000000000000000000000000000000001",
      vault: "0x0000000000000000000000000000000000000101",
      decimals: 6,
      weightBps: 3334,
      aprBps: 450,
      simulatedAprPercent: 4.5,
      assetsRaw: "0",
      valueMicroUsdc: "0",
      pendingYieldRaw: "0",
    },
    {
      symbol: "USDT",
      asset: "0x0000000000000000000000000000000000000002",
      vault: "0x0000000000000000000000000000000000000102",
      decimals: 6,
      weightBps: 3333,
      aprBps: 600,
      simulatedAprPercent: 6.0,
      assetsRaw: "0",
      valueMicroUsdc: "0",
      pendingYieldRaw: "0",
    },
    {
      symbol: "USDS",
      asset: "0x0000000000000000000000000000000000000003",
      vault: "0x0000000000000000000000000000000000000103",
      decimals: 18,
      weightBps: 3333,
      aprBps: 800,
      simulatedAprPercent: 8.0,
      assetsRaw: "0",
      valueMicroUsdc: "0",
      pendingYieldRaw: "0",
    },
  ];

  private nextTxHash(): string {
    this.txCounter += 1;
    return `0x${this.txCounter.toString(16).padStart(64, "0")}`;
  }

  private syncPositions(): void {
    let remaining = this.totalValue;
    for (let i = 0; i < this.strategies.length; i++) {
      const s = this.strategies[i];
      const isLast = i === this.strategies.length - 1;
      const val = isLast ? remaining : (this.totalValue * BigInt(s.weightBps)) / 10_000n;
      remaining -= val;
      s.valueMicroUsdc = val.toString();
      const scale = s.decimals > 6 ? 10n ** BigInt(s.decimals - 6) : 1n;
      s.assetsRaw = (val * scale).toString();
    }
  }

  /** Test helper to simulate accrued yield before the next harvest. */
  simulatePendingYield(microUsdc: bigint): void {
    this.pendingYieldBonus += microUsdc;
  }

  /** Test helper to simulate Curve StableSwap-NG swap fee on deposit (e.g. 4 bps = 0.04%). */
  setSwapFeeBps(bps: number): void {
    this.swapFeeBps = bps;
  }

  async getVaultState(): Promise<VaultState> {
    this.syncPositions();
    return {
      chainId: 11155111,
      fundVault: "0x0000000000000000000000000000000000000fff",
      totalValueMicroUsdc: this.totalValue.toString(),
      strategies: structuredClone(this.strategies),
    };
  }

  async mintAndDeposit(amountMicroUsdc: bigint): Promise<ChainMutationResult> {
    const valueBefore = this.totalValue + this.pendingYieldBonus;
    this.pendingYieldBonus = 0n;
    const fee = (amountMicroUsdc * BigInt(this.swapFeeBps)) / 10_000n;
    this.totalValue = valueBefore + amountMicroUsdc - fee;
    this.syncPositions();
    return {
      txHash: this.nextTxHash(),
      valueBeforeMicroUsdc: valueBefore.toString(),
      valueAfterMicroUsdc: this.totalValue.toString(),
    };
  }

  async withdraw(
    amountMicroUsdc: bigint,
    _to?: `0x${string}`,
    minOutMicroUsdc?: bigint,
  ): Promise<ChainWithdrawResult> {
    const valueBefore = this.totalValue + this.pendingYieldBonus;
    this.pendingYieldBonus = 0n;
    const requested = amountMicroUsdc > valueBefore ? valueBefore : amountMicroUsdc;
    if (requested <= 0n) {
      throw new Error("FundVault has zero withdrawable balance.");
    }
    const fee = (requested * BigInt(this.swapFeeBps)) / 10_000n;
    const amountOut = requested - fee;
    if (minOutMicroUsdc !== undefined && amountOut < minOutMicroUsdc) {
      throw new Error("Insufficient withdrawal output after slippage.");
    }
    this.totalValue = valueBefore - requested;
    this.syncPositions();
    return {
      txHash: this.nextTxHash(),
      amountOutMicroUsdc: amountOut.toString(),
      valueBeforeMicroUsdc: valueBefore.toString(),
      valueAfterMicroUsdc: this.totalValue.toString(),
    };
  }

  async harvest(): Promise<ChainMutationResult> {
    const valueBefore = this.totalValue;
    this.totalValue += this.pendingYieldBonus;
    this.pendingYieldBonus = 0n;
    this.syncPositions();
    return {
      txHash: this.nextTxHash(),
      valueBeforeMicroUsdc: valueBefore.toString(),
      valueAfterMicroUsdc: this.totalValue.toString(),
    };
  }

  async rebalanceToWeights(
    targetWeightsBps: Record<string, number>,
  ): Promise<ChainMutationResult> {
    const valueBefore = this.totalValue + this.pendingYieldBonus;
    this.pendingYieldBonus = 0n;
    this.totalValue = valueBefore;
    for (const s of this.strategies) {
      if (targetWeightsBps[s.symbol] !== undefined) {
        s.weightBps = targetWeightsBps[s.symbol];
      }
    }
    this.syncPositions();
    return {
      txHash: this.nextTxHash(),
      valueBeforeMicroUsdc: valueBefore.toString(),
      valueAfterMicroUsdc: this.totalValue.toString(),
    };
  }

  async setMockApr(
    symbolOrVault: string,
    aprBps: number,
  ): Promise<{ txHash: string; vault: string; aprBps: number }> {
    const strat = this.strategies.find(
      (s) =>
        s.symbol.toUpperCase() === symbolOrVault.toUpperCase() ||
        s.vault.toLowerCase() === symbolOrVault.toLowerCase(),
    );
    if (!strat) {
      throw new Error(`Unknown vault or token symbol: ${symbolOrVault}`);
    }
    strat.aprBps = aprBps;
    strat.simulatedAprPercent = aprBps / 100;
    return { txHash: this.nextTxHash(), vault: strat.vault, aprBps };
  }
}

export function createChainClient(config: AppConfig): ChainClient {
  if (config.chainMode === "mock") {
    return new MockChainClient();
  }
  return new ViemChainClient(config);
}
