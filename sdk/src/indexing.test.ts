import { describe, expect, it } from "vitest";
import { ABI_REVISION } from "./abis.js";
import { robinhoodMainnet } from "./deployments.js";
import { getPonsIndexingManifest, PONS_INDEXING_MANIFEST_VERSION } from "./indexing.js";

describe("Pons indexing manifest", () => {
  it("pins the complete source topology to deployment provenance", () => {
    const manifest = getPonsIndexingManifest(robinhoodMainnet.chainId);
    expect(manifest).toMatchObject({
      schemaVersion: PONS_INDEXING_MANIFEST_VERSION,
      abiRevision: ABI_REVISION,
      coverage: "pons-v2-public-events",
      chainId: robinhoodMainnet.chainId,
      startBlock: robinhoodMainnet.startBlock,
    });
    expect(manifest.contracts.map(({ name }) => name)).toEqual([
      "PonsV2Factory",
      "PonsV2Curve",
      "PonsV2MemeHook",
      "PonsV2FeeEscrow",
      "PonsV2BuybackVault",
      "PonsLaunchToken",
      "PonsV2Forwarder",
    ]);
    expect(manifest.dependencies).toEqual([{
      name: "UniswapV4PoolManager",
      artifact: "@reptilianhq/pons-sdk/artifacts/UniswapV4PoolManager.json",
      events: ["Swap"],
      filters: [{
        event: "Swap",
        parameter: "id",
        includeWhenRegisteredBy: {
          contract: "PonsV2MemeHook",
          event: "PoolRegistered",
          parameter: "poolId",
        },
      }],
    }]);
    const { contracts, startBlock } = robinhoodMainnet;
    const fixed = { kind: "fixed", startBlock };
    const dynamic = { kind: "dynamic", startFrom: "discovery-block" };
    const launched = { contract: "PonsV2Factory", event: "TokenLaunched" };
    expect(manifest.sources).toEqual([
      { ...fixed, contract: "PonsV2Forwarder", address: contracts.forwarder, expectedRuntimeCodeHash: robinhoodMainnet.forwarderRuntimeCodeHash },
      { ...fixed, contract: "PonsV2Factory", address: contracts.factory, expectedRuntimeCodeHash: robinhoodMainnet.factoryRuntimeCodeHash },
      { ...fixed, contract: "PonsV2MemeHook", address: contracts.memeHook, expectedRuntimeCodeHash: robinhoodMainnet.memeHookRuntimeCodeHash },
      { ...fixed, contract: "PonsV2FeeEscrow", address: contracts.feeEscrow, expectedRuntimeCodeHash: robinhoodMainnet.feeEscrowRuntimeCodeHash },
      { ...fixed, contract: "PonsV2BuybackVault", address: contracts.buybackVault, expectedRuntimeCodeHash: robinhoodMainnet.buybackVaultRuntimeCodeHash },
      {
        kind: "shared",
        selection: "verified-pool-ids",
        filterAt: "ingestion",
        emptySelection: "no-subscription",
        contract: "UniswapV4PoolManager",
        address: contracts.poolManager,
        startBlock,
      },
      { ...dynamic, contract: "PonsV2Curve", registeredBy: { ...launched, addressParameter: "curve" } },
      { ...dynamic, contract: "PonsLaunchToken", registeredBy: { ...launched, addressParameter: "token" } },
    ]);
  });

  it("is deeply immutable", () => {
    const manifest = getPonsIndexingManifest();
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.isFrozen(manifest.contracts)).toBe(true);
    expect(Object.isFrozen(manifest.dependencies[0]?.filters[0]?.includeWhenRegisteredBy)).toBe(true);
    expect(Object.isFrozen(manifest.sources[0])).toBe(true);
  });
});
