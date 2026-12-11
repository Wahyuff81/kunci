import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  claimableNow,
  countdownText,
  parseAssetUnit,
  schedulePhase,
  validateSchedule,
  vestedFraction,
  vestedQuantity,
} from "../public/vesting-logic.js";

// Mirrors off-chain/src/vesting.test.ts for the browser copy of the logic.

const BENEFICIARY = { kind: "key", hash: "11".repeat(28) };
const LOCKER = { kind: "key", hash: "22".repeat(28) };
const TOKEN = { policyId: "aa".repeat(28), assetName: "4b554e4349", total: 1_000_000n };

function schedule(overrides = {}) {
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
  it("accepts cliff at start and at end", () => {
    assert.equal(validateSchedule(schedule({ cliffTime: 0 })).cliffTime, 0);
    assert.equal(validateSchedule(schedule({ cliffTime: 1000 })).cliffTime, 1000);
  });

  it("rejects a cliff outside [start, end]", () => {
    assert.throws(() => validateSchedule(schedule({ startTime: 100, cliffTime: 99 })), /cliffTime/);
    assert.throws(() => validateSchedule(schedule({ cliffTime: 1001 })), /cliffTime/);
  });

  it("rejects duplicates and non-positive totals, sorts ada first", () => {
    assert.throws(() => validateSchedule(schedule({ assets: [TOKEN, TOKEN] })), /duplicate/);
    assert.throws(
      () => validateSchedule(schedule({ assets: [{ ...TOKEN, total: 0n }] })),
      /positive/,
    );
    const sorted = validateSchedule(
      schedule({ assets: [TOKEN, { policyId: "", assetName: "", total: 5n }] }),
    );
    assert.equal(sorted.assets[0].policyId, "");
  });
});

describe("vestedQuantity / claimableNow", () => {
  it("zero before cliff, accrued at cliff, linear, full at end", () => {
    assert.equal(vestedQuantity(1_000_000n, 0, 250, 1000, 249), 0n);
    assert.equal(vestedQuantity(1_000_000n, 0, 250, 1000, 250), 250_000n);
    assert.equal(vestedQuantity(1_000_000n, 0, 250, 1000, 500), 500_000n);
    assert.equal(vestedQuantity(1_000_000n, 0, 250, 1000, 1000), 1_000_000n);
  });

  it("claimable subtracts earlier claims", () => {
    const unit = TOKEN.policyId + TOKEN.assetName;
    const position = { schedule: schedule(), amounts: { [unit]: 500_000n } };
    assert.equal(claimableNow(position, 750)[unit], 250_000n);
    assert.equal(claimableNow(position, 100)[unit], 0n);
  });
});

describe("display helpers", () => {
  it("phase and fraction follow the cliff", () => {
    assert.equal(schedulePhase(schedule(), 100), "cliff");
    assert.equal(schedulePhase(schedule(), 500), "vesting");
    assert.equal(schedulePhase(schedule(), 1500), "vested");
    assert.equal(schedulePhase(schedule(), 2001), "recoverable");
    assert.equal(vestedFraction(schedule(), 100), 0);
    assert.equal(vestedFraction(schedule(), 500), 0.5);
    assert.equal(vestedFraction(schedule(), 1000), 1);
  });

  it("countdown and unit parsing", () => {
    assert.equal(countdownText(90_000, 0), "1m 30s");
    assert.deepEqual(parseAssetUnit("lovelace"), { policyId: "", assetName: "" });
    assert.deepEqual(parseAssetUnit("aa".repeat(28) + "4b554e4349"), {
      policyId: "aa".repeat(28),
      assetName: "4b554e4349",
    });
    assert.throws(() => parseAssetUnit("xyz"), /Asset unit/);
  });
});
