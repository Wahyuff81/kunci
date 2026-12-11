import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import {
  claimableNow,
  decodeSchedule,
  getVestingValidator,
  KunciVesting,
  scheduleDatum,
  sortBundle,
  validateSchedule,
  vestedQuantity,
  type VestingSchedule,
} from "./vesting.js";

// Offline tests for the KUNCI cliff-vesting builder: schedule validation
// (the builder is the safety net — the validator makes malformed datums
// unspendable), the vested-amount mirror of the on-chain function, and
// datum encode/decode. No wallet or network needed.

const BENEFICIARY = { kind: "key", hash: "11".repeat(28) } as const;
const LOCKER = { kind: "key", hash: "22".repeat(28) } as const;
const TOKEN = {
  policyId: "aa".repeat(28),
  assetName: "4b554e4349", // "KUNCI"
  total: 1_000_000n,
};

// start 0, cliff 250, end 1000, recovery 2000 (ms offsets, readable math).
function schedule(overrides: Partial<VestingSchedule> = {}): VestingSchedule {
  return {
    beneficiary: BENEFICIARY,
    locker: LOCKER,
    assets: [TOKEN],
    startTime: 0,
    cliffTime: 250,
    endTime: 1000,
    recoveryTime: 2000,
    ...overrides,
  };
}

describe("validateSchedule", () => {
  it("accepts a well-formed schedule", () => {
    expect(validateSchedule(schedule()).cliffTime).toBe(250);
  });

  it("accepts cliff at start and at end (pure linear / full unlock)", () => {
    expect(validateSchedule(schedule({ cliffTime: 0 })).cliffTime).toBe(0);
    expect(validateSchedule(schedule({ cliffTime: 1000 })).cliffTime).toBe(1000);
  });

  it("rejects a cliff before start or after end (unspendable on-chain)", () => {
    expect(() => validateSchedule(schedule({ cliffTime: -1 }))).toThrow(/cliffTime/);
    expect(() =>
      validateSchedule(schedule({ startTime: 100, cliffTime: 99 })),
    ).toThrow(/cliffTime/);
    expect(() => validateSchedule(schedule({ cliffTime: 1001 }))).toThrow(/cliffTime/);
  });

  it("rejects start >= end and recovery <= end", () => {
    expect(() => validateSchedule(schedule({ startTime: 1000, cliffTime: 1000 }))).toThrow(
      /startTime/,
    );
    expect(() => validateSchedule(schedule({ recoveryTime: 1000 }))).toThrow(
      /recoveryTime/,
    );
  });

  it("rejects empty bundles, non-positive totals, and duplicates", () => {
    expect(() => validateSchedule(schedule({ assets: [] }))).toThrow(/at least one/);
    expect(() =>
      validateSchedule(schedule({ assets: [{ ...TOKEN, total: 0n }] })),
    ).toThrow(/positive/);
    expect(() => validateSchedule(schedule({ assets: [TOKEN, TOKEN] }))).toThrow(
      /duplicate/,
    );
  });

  it("rejects malformed credential hashes and asset names", () => {
    expect(() =>
      validateSchedule(schedule({ beneficiary: { kind: "key", hash: "xyz" } })),
    ).toThrow(/beneficiary/);
    expect(() =>
      validateSchedule(schedule({ assets: [{ ...TOKEN, assetName: "abc" }] })),
    ).toThrow(/asset name/);
  });

  it("sorts the bundle into datum order (ada first, then ascending keys)", () => {
    const sorted = validateSchedule(
      schedule({
        assets: [
          { policyId: "bb".repeat(28), assetName: "", total: 1n },
          TOKEN,
          { policyId: "", assetName: "", total: 2_000_000n },
        ],
      }),
    );
    expect(sorted.assets.map((a) => a.policyId)).toEqual([
      "",
      "aa".repeat(28),
      "bb".repeat(28),
    ]);
    expect(sortBundle([TOKEN, { ...TOKEN, assetName: "" }])[0]!.assetName).toBe("");
  });
});

describe("vestedQuantity (mirror of on-chain vested_quantity)", () => {
  const total = 1_000_000n;
  it("is zero before the cliff, accrued amount at the cliff", () => {
    expect(vestedQuantity(total, 0, 250, 1000, 249)).toBe(0n);
    expect(vestedQuantity(total, 0, 250, 1000, 250)).toBe(250_000n);
  });

  it("is linear after the cliff and full at/after end", () => {
    expect(vestedQuantity(total, 0, 250, 1000, 500)).toBe(500_000n);
    expect(vestedQuantity(total, 0, 250, 1000, 999)).toBe(999_000n);
    expect(vestedQuantity(total, 0, 250, 1000, 1000)).toBe(total);
    expect(vestedQuantity(total, 0, 250, 1000, 5000)).toBe(total);
  });

  it("floors, never over-releases", () => {
    // 10 * 1/3 = 3.33 -> 3
    expect(vestedQuantity(10n, 0, 0, 3, 1)).toBe(3n);
    expect(vestedQuantity(10n, 0, 3, 3, 2)).toBe(0n);
    expect(vestedQuantity(10n, 0, 3, 3, 3)).toBe(10n);
  });
});

describe("claimableNow", () => {
  const unit = TOKEN.policyId + TOKEN.assetName;
  it("subtracts what earlier claims already took", () => {
    // Half claimed already (500k of 1M left), now at 750 -> 750k vested,
    // so 250k more is claimable.
    const position = { schedule: schedule(), amounts: { [unit]: 500_000n } };
    expect(claimableNow(position, 750)[unit]).toBe(250_000n);
    expect(claimableNow(position, 500)[unit]).toBe(0n);
    expect(claimableNow(position, 100)[unit]).toBe(0n); // before cliff
  });
});

describe("datum encode/decode", () => {
  it("round-trips a schedule through CBOR", () => {
    const original = schedule({
      assets: [TOKEN, { policyId: "", assetName: "", total: 5_000_000n }],
      startTime: 1_700_000_000_000,
      cliffTime: 1_700_100_000_000,
      endTime: 1_700_200_000_000,
      recoveryTime: 1_700_300_000_000,
    });
    const cbor = serializeData(scheduleDatum(original));
    const decoded = decodeSchedule(cbor);
    expect(decoded.beneficiary).toEqual(BENEFICIARY);
    expect(decoded.locker).toEqual(LOCKER);
    expect(decoded.startTime).toBe(original.startTime);
    expect(decoded.cliffTime).toBe(original.cliffTime);
    expect(decoded.endTime).toBe(original.endTime);
    expect(decoded.recoveryTime).toBe(original.recoveryTime);
    // Bundle comes back in datum (sorted) order: ada first.
    expect(decoded.assets).toEqual([
      { policyId: "", assetName: "", total: 5_000_000n },
      TOKEN,
    ]);
  });

  it("rejects a datum that is not a VestingDatum", () => {
    expect(() => decodeSchedule(serializeData(42))).toThrow(/VestingDatum/);
  });
});

describe("bundled validator", () => {
  it.runIf(hasBundledBlueprint())("derives the script address offline", () => {
    expect(getVestingValidator().length).toBeGreaterThan(0);
    const vesting = new KunciVesting({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preprod",
    });
    expect(vesting.scriptHash).toMatch(/^[0-9a-f]{56}$/);
    // Blueprint hash recorded when the validator was built (11 Dec 2026).
    expect(vesting.scriptHash).toBe(
      "3c5c20433c0269ab9435cfea81ea1e6b0ab683971457c2f8ea0822b5",
    );
    expect(vesting.scriptAddress.startsWith("addr_test")).toBe(true);
  });
});
