import { getAddress, keccak256, type PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { ABI_REVISION } from "./abis.js";
import { assertCompatibleDeployment } from "./compatibility.js";
import { robinhoodMainnet, type PonsDeployment } from "./deployments.js";

const factoryBytecode = "0x6000" as const;
const forwarderBytecode = "0x6001" as const;
const memeHookBytecode = "0x6002" as const;
const feeEscrowBytecode = "0x6003" as const;
const buybackVaultBytecode = "0x6004" as const;

function deployment(overrides: Partial<PonsDeployment> = {}): PonsDeployment {
  return {
    ...robinhoodMainnet,
    factoryRuntimeCodeHash: keccak256(factoryBytecode),
    forwarderRuntimeCodeHash: keccak256(forwarderBytecode),
    memeHookRuntimeCodeHash: keccak256(memeHookBytecode),
    feeEscrowRuntimeCodeHash: keccak256(feeEscrowBytecode),
    buybackVaultRuntimeCodeHash: keccak256(buybackVaultBytecode),
    ...overrides,
  };
}

function compatibleClient(target = deployment()) {
  const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
    if (functionName === "factory") return target.contracts.factory;
    const key = functionName === "launchForwarder" ? "forwarder" : functionName;
    return target.contracts[key as keyof typeof target.contracts];
  });
  return {
    getChainId: vi.fn().mockResolvedValue(target.chainId),
    getBlockNumber: vi.fn().mockResolvedValue(123n),
    getBytecode: vi.fn(async ({ address }) => {
      if (address === target.contracts.forwarder) return forwarderBytecode;
      if (address === target.contracts.memeHook) return memeHookBytecode;
      if (address === target.contracts.feeEscrow) return feeEscrowBytecode;
      if (address === target.contracts.buybackVault) return buybackVaultBytecode;
      return factoryBytecode;
    }),
    readContract,
  } as unknown as PublicClient;
}

describe("deployment compatibility", () => {
  it("verifies code and every dependency pointer at one block", async () => {
    const target = deployment();
    const client = compatibleClient(target);

    const report = await assertCompatibleDeployment(client, target);

    expect(report).toEqual({
      chainId: target.chainId,
      blockNumber: 123n,
      abiRevision: ABI_REVISION,
      factoryCodeHash: keccak256(factoryBytecode),
      forwarderCodeHash: keccak256(forwarderBytecode),
      memeHookCodeHash: keccak256(memeHookBytecode),
      feeEscrowCodeHash: keccak256(feeEscrowBytecode),
      buybackVaultCodeHash: keccak256(buybackVaultBytecode),
      pointers: target.contracts,
    });
    expect(client.readContract).toHaveBeenCalledTimes(12);
    for (const call of vi.mocked(client.readContract).mock.calls) {
      expect(call[0]).toMatchObject({ blockNumber: 123n });
    }
    expect(client.getBytecode).toHaveBeenCalledTimes(5);
    for (const call of vi.mocked(client.getBytecode).mock.calls) {
      expect(call[0]).toMatchObject({ blockNumber: 123n });
    }
  });

  it("fails closed on the wrong chain before reading bytecode", async () => {
    const target = deployment();
    const client = compatibleClient(target);
    vi.mocked(client.getChainId).mockResolvedValue(target.chainId + 1);

    await expect(assertCompatibleDeployment(client, target)).rejects.toMatchObject({ code: "CHAIN_MISMATCH" });
    expect(client.getBytecode).not.toHaveBeenCalled();
  });

  it.each(["factory", "forwarder", "memeHook", "feeEscrow", "buybackVault"] as const)("fails closed on missing or changed %s code", async (name) => {
    const target = deployment();
    for (const [bytecode, code] of [[undefined, "CODE_MISSING"], ["0x60ff", "CODE_HASH_MISMATCH"]] as const) {
      const compatible = compatibleClient(target);
      const client = {
        ...compatible,
        getBytecode: async (args: Parameters<PublicClient["getBytecode"]>[0]) =>
          args.address === target.contracts[name] ? bytecode : compatible.getBytecode(args),
      } as unknown as PublicClient;
      await expect(assertCompatibleDeployment(client, target)).rejects.toMatchObject({ code, path: `contracts.${name}` });
    }
  });

  it("reports a changed factory dependency by its stable path", async () => {
    const target = deployment();
    const client = compatibleClient(target);
    vi.mocked(client.readContract).mockImplementation(async ({ functionName }: { functionName: string }) => {
      if (functionName === "factory") return target.contracts.factory;
      if (functionName === "locker") return getAddress("0x9999999999999999999999999999999999999999");
      const key = functionName === "launchForwarder" ? "forwarder" : functionName;
      return target.contracts[key as keyof typeof target.contracts];
    });

    await expect(assertCompatibleDeployment(client, target)).rejects.toMatchObject({
      code: "POINTER_MISMATCH",
      path: "contracts.locker",
    });
  });
});
