import { readFileSync } from "node:fs";
import { decodeEventLog, decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { ponsFeeEscrowAbi, ponsForwarderAbi } from "./abis.js";
import { robinhoodMainnet } from "./deployments.js";
import * as receipts from "./receipts.js";

// Pinned finalized receipts: the integration evidence between the deployed
// contracts and this SDK. Each verifier is fed a real Robinhood Chain receipt
// and must classify it as matched with the evidence recorded at pin time.
// The deployment identity block is asserted against the pinned deployment
// so that any compatibility change (code hash, ABI revision, source commit,
// address) fails here until the receipts are re-pinned.

interface PinnedReceipt {
  emitter: Address;
  transactionHash: Hex;
  blockNumber: number;
  evidence: Record<string, unknown>;
  transaction: { from: Address; to: Address; value: Hex; input: Hex };
  receipt: { status: Hex; logs: readonly { address: Address; topics: [Hex, ...Hex[]]; data: Hex }[] };
}

interface PinnedFixture {
  pinnedAtBlock: number;
  deployment: {
    chainId: number;
    abiRevision: string;
    sourceCommit: string;
    startBlock: string;
    factoryRuntimeCodeHash: Hex;
    forwarderRuntimeCodeHash: Hex;
    memeHookRuntimeCodeHash: Hex;
    feeEscrowRuntimeCodeHash: Hex;
    buybackVaultRuntimeCodeHash: Hex;
    contracts: Record<"factory" | "forwarder" | "memeHook" | "feeEscrow" | "buybackVault", Address>;
  };
  receipts: Record<string, PinnedReceipt>;
  /** A launch made through another contract, so the forwarder's caller is not the token recipient. */
  routedLaunch: Omit<PinnedReceipt, "emitter" | "evidence"> & { pinnedAtBlock: number };
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/robinhood-mainnet-receipts.json", import.meta.url), "utf8"),
) as PinnedFixture;

const FINALITY_DEPTH = 5_000;

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Event IDs as the deployed escrow emits them, copied from the pinned logs rather than derived from the ABI. */
const CREDIT_TOPICS = new Set<Hex>([
  "0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5",
  "0x5d104c62f50449fadfe6f4013c8f36588d32737f94b5ac9b83ddad33b3e1ffdf",
]);

const addressWord = (word: Hex) => getAddress(`0x${word.slice(-40)}`);

const verifiers: Record<string, (pinned: PinnedReceipt) => unknown> = {
  verifyLaunchReceipt: (p) => receipts.verifyLaunchReceipt(p.receipt, p.emitter, {
    forwarder: robinhoodMainnet.contracts.forwarder,
    openingBuy: {},
  }),
  verifyCurveBuyReceipt: (p) => receipts.verifyCurveBuyReceipt(p.receipt, p.emitter),
  verifyCurveSellReceipt: (p) => receipts.verifyCurveSellReceipt(p.receipt, p.emitter),
  verifyPoolGraduatedReceipt: (p) => receipts.verifyPoolGraduatedReceipt(p.receipt, p.emitter),
  verifyFeesSweptReceipt: (p) => receipts.verifyFeesSweptReceipt(p.receipt, p.emitter),
  verifyBuybackLockedReceipt: (p) => receipts.verifyBuybackLockedReceipt(p.receipt, p.emitter),
  verifyLaunchSweptReceipt: (p) => receipts.verifyLaunchSweptReceipt(p.receipt, p.emitter),
  verifyCreatorFeeRecipientUpdatedReceipt: (p) => receipts.verifyCreatorFeeRecipientUpdatedReceipt(p.receipt, p.emitter),
  verifyBuybackEnabledUpdatedReceipt: (p) => receipts.verifyBuybackEnabledUpdatedReceipt(p.receipt, p.emitter),
  verifyPoolFeesSweptReceipt: (p) => receipts.verifyPoolFeesSweptReceipt(p.receipt, p.emitter),
  verifyNativeFeesClaimedReceipt: (p) => receipts.verifyNativeFeesClaimedReceipt(p.receipt, p.emitter),
  verifyTokenFeesClaimedReceipt: (p) => receipts.verifyTokenFeesClaimedReceipt(p.receipt, p.emitter),
  verifyBuybackReleasedReceipt: (p) => receipts.verifyBuybackReleasedReceipt(p.receipt, p.emitter),
};

/** Evidence is stored with bigint fields as decimal strings. */
function stringifyEvidence(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, child) => (typeof child === "bigint" ? child.toString() : child)));
}

describe("pinned Robinhood Chain receipts", () => {
  it("were pinned against the deployment this SDK currently targets", () => {
    const d = fixture.deployment;
    expect(d.chainId).toBe(robinhoodMainnet.chainId);
    expect(d.abiRevision).toBe(robinhoodMainnet.abiRevision);
    expect(d.sourceCommit).toBe(robinhoodMainnet.sourceCommit);
    expect(BigInt(d.startBlock)).toBe(robinhoodMainnet.startBlock);
    expect(d.factoryRuntimeCodeHash).toBe(robinhoodMainnet.factoryRuntimeCodeHash);
    expect(d.forwarderRuntimeCodeHash).toBe(robinhoodMainnet.forwarderRuntimeCodeHash);
    expect(d.memeHookRuntimeCodeHash).toBe(robinhoodMainnet.memeHookRuntimeCodeHash);
    expect(d.feeEscrowRuntimeCodeHash).toBe(robinhoodMainnet.feeEscrowRuntimeCodeHash);
    expect(d.buybackVaultRuntimeCodeHash).toBe(robinhoodMainnet.buybackVaultRuntimeCodeHash);
    for (const [name, address] of Object.entries(d.contracts)) {
      expect(getAddress(address)).toBe(robinhoodMainnet.contracts[name as keyof typeof d.contracts]);
    }
  });

  it("covers every exported receipt verifier exactly once", () => {
    const exported = Object.keys(receipts).filter((name) => /^verify\w+Receipt$/.test(name)).sort();
    expect(Object.keys(fixture.receipts).sort()).toEqual(exported);
    expect(Object.keys(verifiers).sort()).toEqual(exported);
  });

  for (const [name, pinned] of Object.entries(fixture.receipts)) {
    describe(name, () => {
      it("is a finalized transaction after the deployment start block", () => {
        expect(pinned.blockNumber).toBeGreaterThanOrEqual(Number(robinhoodMainnet.startBlock));
        expect(pinned.blockNumber + FINALITY_DEPTH).toBeLessThan(fixture.pinnedAtBlock);
        expect(pinned.receipt.status).toBe("0x1");
      });

      it("classifies the pinned receipt as matched with the recorded evidence", () => {
        const verify = verifiers[name];
        expect(verify, `no verifier binding for ${name}`).toBeDefined();
        const evidence = verify!(pinned);
        expect(stringifyEvidence(evidence)).toEqual(pinned.evidence);
      });

      it("rejects the same receipt when attributed to the wrong emitter", () => {
        const wrongEmitter = getAddress(`0x${"ee".repeat(20)}`);
        let caught: unknown;
        try {
          verifiers[name]!({ ...pinned, emitter: wrongEmitter });
        } catch (error) {
          caught = error;
        }
        expect(caught).toMatchObject({ code: "EVENT_NOT_FOUND" });
      });
    });
  }

  it("pins a launch whose mined transaction decodes as the forwarder's launchAndBuy", () => {
    const launch = fixture.receipts.verifyLaunchReceipt!;
    expect(getAddress(launch.transaction.to)).toBe(robinhoodMainnet.contracts.forwarder);
    const decoded = decodeFunctionData({ abi: ponsForwarderAbi, data: launch.transaction.input });
    expect(decoded.functionName).toBe("launchAndBuy");
    expect(BigInt(launch.transaction.value)).toBeGreaterThan(0n);
  });

  it("decodes every escrow credit, matching token credits to the transfers that paid them", () => {
    const escrow = robinhoodMainnet.contracts.feeEscrow;
    const seen = { Credited: 0, CreditedToken: 0, paidOut: 0 };
    // Two verifiers pin the same transaction; read each one once.
    const distinct = new Map(Object.values(fixture.receipts).map((pinned) => [pinned.transactionHash, pinned.receipt]));
    for (const receipt of distinct.values()) {
      const transfers = receipt.logs.filter((log) => log.topics[0] === TRANSFER_TOPIC && log.topics.length === 3);
      for (const log of receipt.logs) {
        if (getAddress(log.address) !== escrow || !CREDIT_TOPICS.has(log.topics[0])) continue;
        const event = decodeEventLog({ abi: ponsFeeEscrowAbi, topics: log.topics, data: log.data, strict: true });
        if (event.eventName === "CreditedToken") {
          const { recipient, token, depositor, amount } = event.args;
          expect(transfers.some((transfer) => getAddress(transfer.address) === token
            && addressWord(transfer.topics[1]!) === depositor
            && addressWord(transfer.topics[2]!) === escrow
            && BigInt(transfer.data) === amount), `no matching transfer into escrow for ${recipient}`).toBe(true);
          expect(recipient).toBe(addressWord(log.topics[1]!));
          expect([token, depositor, escrow]).not.toContain(recipient);
          // Where the credit is claimed in the same transaction, the payout names the recipient.
          if (transfers.some((transfer) => getAddress(transfer.address) === token
            && addressWord(transfer.topics[1]!) === escrow
            && addressWord(transfer.topics[2]!) === recipient
            && BigInt(transfer.data) === amount)) seen.paidOut += 1;
          seen.CreditedToken += 1;
        } else {
          expect(event.eventName).toBe("Credited");
          if (event.eventName !== "Credited") continue;
          const { recipient, depositor, amount } = event.args;
          // Native transfers emit no log. The payer is the curve, which logs in the same receipt; the recipient does not.
          const emitters = receipt.logs.map((entry) => getAddress(entry.address));
          expect(emitters).toContain(depositor);
          expect(recipient).toBe(addressWord(log.topics[1]!));
          expect(emitters).not.toContain(recipient);
          expect(amount).toBe(BigInt(log.data));
          seen.Credited += 1;
        }
      }
    }
    expect(seen).toEqual({ Credited: 2, CreditedToken: 6, paidOut: 1 });
  });

  it("tells the launching contract from the wallet that receives the opening buy", () => {
    const { transaction, receipt, blockNumber, pinnedAtBlock } = fixture.routedLaunch;
    expect(blockNumber + FINALITY_DEPTH).toBeLessThan(pinnedAtBlock);
    const { launch, openingBuy } = receipts.verifyLaunchReceipt(receipt, robinhoodMainnet.contracts.factory, {
      forwarder: robinhoodMainnet.contracts.forwarder,
      openingBuy: {},
    });
    expect(openingBuy!.launcher).toBe(getAddress(transaction.to));
    expect(openingBuy!.recipient).toBe(getAddress(transaction.from));
    expect(openingBuy!.launcher).not.toBe(openingBuy!.recipient);
    expect(receipt.logs.some((log) => log.topics[0] === TRANSFER_TOPIC
      && getAddress(log.address) === launch.token
      && addressWord(log.topics[2]!) === openingBuy!.recipient
      && BigInt(log.data) === openingBuy!.tokensReceived)).toBe(true);
  });
});
