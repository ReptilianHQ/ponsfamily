import { getAddress, zeroAddress, type PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { robinhoodMainnet } from "./deployments.js";
import { GraduationPhase, derivePonsGraduatedPoolId, readBuybackVest, readFeeEscrowBalances, readLaunchConfigs, readLaunchIndexingSnapshotAtBlock, readLaunchLifecycle } from "./reads.js";

const token = getAddress("0x1111111111111111111111111111111111111111");
const curve = getAddress("0x2222222222222222222222222222222222222222");

function indexingFixture(overrides: { curve?: Record<string, unknown>; launch?: Record<string, unknown> } = {}) {
  const config = {
    supply: 1_000n,
    curveFeeBps: 100,
    phantomQuote: 250n,
    graduationThreshold: 500n,
    poolFee: 10_000,
    tickSpacing: 200,
    enabled: true,
  };
  const policy = {
    protocolFeeRecipient: token,
    protocolFeeShareBps: 3_000,
    buybackBurnBps: 2_000,
    hookFeeBps: 100,
    maxInternalPriceImpactBps: 500,
  };
  const launch = {
    token,
    curve,
    deployer: token,
    creatorFeeRecipient: token,
    pairToken: zeroAddress,
    graduationThreshold: 500n,
    poolFee: 10_000,
    tickSpacing: 200,
    creatorTaxBps: 50,
    buybackEnabled: true,
    phase: GraduationPhase.NotGraduated,
    sweptQuote: 0n,
    sweptTokens: 0n,
    sweptAt: 0n,
    exists: true,
    ...overrides.launch,
  };
  const curveReads: Record<string, unknown> = {
    token, pairToken: zeroAddress, feeBps: 100n, phantomQuote: 250n, graduationThreshold: 500n, ...overrides.curve,
  };
  const readContract = vi.fn(async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => {
    expect(blockNumber).toBe(123n);
    if (functionName in curveReads) return curveReads[functionName];
    if (functionName === "getLaunchedToken") return launch;
    if (functionName === "getLaunchConfig") return config;
    if (functionName === "getLaunchFeePolicy") return policy;
    throw new Error(`Unexpected read ${functionName}`);
  });
  const client = { getBlockNumber: vi.fn(), readContract } as unknown as PublicClient;
  return { client, readContract, config, policy, launch };
}

describe("Pons reads", () => {
  it("rejects an implausible launch config count before allocating", async () => {
    const client = {
      getBlockNumber: vi.fn().mockResolvedValue(123n),
      readContract: vi.fn().mockResolvedValue(10_001n),
    } as unknown as PublicClient;

    await expect(readLaunchConfigs(client, robinhoodMainnet)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      path: "launchConfigCount",
    });
    expect(client.readContract).toHaveBeenCalledTimes(1);
  });

  it("reads lifecycle state at one pinned block", async () => {
    const readContract = vi.fn(async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => {
      expect(blockNumber).toBe(123n);
      if (functionName === "getLaunchedToken") return {
        token,
        curve,
        deployer: token,
        creatorFeeRecipient: token,
        pairToken: zeroAddress,
        graduationThreshold: 500n,
        poolFee: 10_000,
        tickSpacing: 200,
        creatorTaxBps: 100,
        buybackEnabled: true,
        phase: GraduationPhase.PoolCreated,
        sweptQuote: 500n,
        sweptTokens: 100n,
        sweptAt: 1n,
        exists: true,
      };
      if (functionName === "token") return token;
      if (functionName === "pairToken") return zeroAddress;
      if (functionName === "feeBps") return 100n;
      if (functionName === "creatorTaxBps") return 50n;
      if (functionName === "graduationThreshold") return 500n;
      if (functionName === "sellableTokens") return 0n;
      if (functionName === "getReserves") return [1_500n, 100n];
      if (functionName === "realQuoteReserve") return 500n;
      if (functionName === "readyToGraduate") return false;
      if (functionName === "graduated") return true;
      if (functionName === "lockedPositions") return 77n;
      throw new Error(`Unexpected read ${functionName}`);
    });
    const client = { getBlockNumber: vi.fn().mockResolvedValue(123n), readContract } as unknown as PublicClient;

    const lifecycle = await readLaunchLifecycle(client, robinhoodMainnet, token);

    expect(lifecycle).toMatchObject({
      blockNumber: 123n,
      phase: GraduationPhase.PoolCreated,
      graduationProgressBps: 10_000n,
      poolPositionId: 77n,
    });
    expect(readContract).toHaveBeenCalledTimes(12);
  });

  it("reads and validates an indexing snapshot at one historical block", async () => {
    const { client, readContract, config, policy, launch } = indexingFixture();

    await expect(readLaunchIndexingSnapshotAtBlock(
      client,
      robinhoodMainnet,
      token,
      0n,
      { blockNumber: 123n },
    )).resolves.toMatchObject({
      blockNumber: 123n,
      launchConfigId: 0n,
      token,
      curve,
      pairToken: zeroAddress,
      launch,
      config,
      policy,
    });
    expect(readContract).toHaveBeenCalledTimes(8);
  });

  it.each([
    ["curve.token", { curve: { token: curve } }],
    ["curve.pairToken", { curve: { pairToken: curve } }],
    ["curve.feeBps", { curve: { feeBps: 101n } }],
    ["curve.graduationThreshold", { curve: { graduationThreshold: 501n } }],
    ["launch.poolKey", { launch: { poolFee: 3_000 } }],
    ["launch.poolKey", { launch: { tickSpacing: 60 } }],
    ["curve.economics", { curve: { phantomQuote: 251n } }],
    ["curve.economics", { curve: { graduationThreshold: 501n }, launch: { graduationThreshold: 501n } }],
  ])("rejects an indexing snapshot with a mismatched %s", async (path, overrides) => {
    const { client } = indexingFixture(overrides);
    await expect(readLaunchIndexingSnapshotAtBlock(client, robinhoodMainnet, token, 0n, { blockNumber: 123n }))
      .rejects.toMatchObject({ code: "POINTER_MISMATCH", path });
  });

  it("derives one token-order-independent graduated pool identity", () => {
    const left = derivePonsGraduatedPoolId({
      token, pairToken: zeroAddress, poolFee: 10_000, tickSpacing: 200,
      memeHook: robinhoodMainnet.contracts.memeHook,
    });
    const right = derivePonsGraduatedPoolId({
      token: zeroAddress, pairToken: token, poolFee: 10_000, tickSpacing: 200,
      memeHook: robinhoodMainnet.contracts.memeHook,
    });
    expect(left).toMatch(/^0x[0-9a-f]{64}$/);
    expect(left).toBe(right);
    expect(derivePonsGraduatedPoolId({
      token, pairToken: zeroAddress, poolFee: 10_000, tickSpacing: -200,
      memeHook: robinhoodMainnet.contracts.memeHook,
    })).toBe("0x8d7049f57226d75b11f91f77fe7080224efa7a7953dbf94f9b2c4c681c222767");
  });

  it("reads escrow claims and buyback vesting at a pinned block", async () => {
    const quote = getAddress("0x3333333333333333333333333333333333333333");
    const readContract = vi.fn(async ({ address, functionName, args, blockNumber }: { address: string; functionName: string; args: readonly unknown[]; blockNumber?: bigint }) => {
      expect(blockNumber).toBe(123n);
      if (functionName.startsWith("balanceOf")) {
        expect(address).toBe(robinhoodMainnet.contracts.feeEscrow);
        expect(args).toEqual(functionName === "balanceOf" ? [account] : [account, quote]);
        return functionName === "balanceOf" ? 5n : 7n;
      }
      expect(address).toBe(robinhoodMainnet.contracts.buybackVault);
      expect(args).toEqual([token]);
      if (functionName === "totalLocked") return 100n;
      if (functionName === "totalReleased") return 20n;
      if (functionName === "vestedAmount") return 30n;
      if (functionName === "releasable") return 10n;
      if (functionName === "vestingTerms") return [account, quote, 3_000];
      throw new Error(`Unexpected read ${functionName}`);
    });
    const account = getAddress("0x4444444444444444444444444444444444444444");
    const client = { getBlockNumber: vi.fn().mockResolvedValue(123n), readContract } as unknown as PublicClient;
    await expect(readFeeEscrowBalances(client, robinhoodMainnet, account, [quote])).resolves.toEqual({
      blockNumber: 123n, recipient: account, native: 5n, tokens: [{ token: quote, balance: 7n }],
    });
    await expect(readBuybackVest(client, robinhoodMainnet, token)).resolves.toMatchObject({
      blockNumber: 123n, token, totalLocked: 100n, totalReleased: 20n, vestedAmount: 30n, releasable: 10n,
      creatorRecipient: account, protocolRecipient: quote, protocolFeeShareBps: 3_000,
    });
  });
});
