// Pure KUNCI cliff-vesting logic for the frontend — no Mesh, no DOM, so it
// can be unit-tested with plain Node (test/vesting-logic.test.mjs).
//
// This mirrors off-chain/src/vesting.ts (validateSchedule, vestedQuantity,
// claimableNow). The validator makes a malformed datum unspendable, so the
// builder side must reject it first — in the browser just as in the library.
// Keep the two in sync; the on-chain function is the source of truth
// (on-chain/lib/cliff_vesting.ak, spec/kunci-vesting.md).

export const MIN_OUTPUT_LOVELACE = 1_500_000n;
export const VESTING_TX_TTL_MS = 600_000;

const HASH_HEX = /^[0-9a-f]{56}$/;
const EVEN_HEX = /^([0-9a-f]{2})*$/;

/** Unit key for an asset: "lovelace" for ada, else policyId + assetName. */
export function assetUnit(asset) {
  return asset.policyId === "" ? "lovelace" : asset.policyId + asset.assetName;
}

/** Bundle in datum order: strictly ascending (policyId, assetName). */
export function sortBundle(assets) {
  return [...assets].sort((a, b) =>
    a.policyId !== b.policyId
      ? a.policyId < b.policyId
        ? -1
        : 1
      : a.assetName < b.assetName
        ? -1
        : a.assetName > b.assetName
          ? 1
          : 0,
  );
}

/**
 * Reject a schedule the validator would make unspendable. Returns the
 * schedule with its bundle sorted into datum order; throws otherwise.
 * Times are POSIX milliseconds; totals are bigint.
 */
export function validateSchedule(schedule) {
  const { beneficiary, locker, startTime, cliffTime, endTime, recoveryTime } =
    schedule;
  for (const [role, credential] of [
    ["beneficiary", beneficiary],
    ["locker", locker],
  ]) {
    if (!HASH_HEX.test(credential.hash)) {
      throw new Error(
        `${role} credential hash must be 28 bytes of lowercase hex, got "${credential.hash}"`,
      );
    }
  }
  for (const [name, time] of [
    ["startTime", startTime],
    ["cliffTime", cliffTime],
    ["endTime", endTime],
    ["recoveryTime", recoveryTime],
  ]) {
    if (!Number.isSafeInteger(time) || time < 0) {
      throw new Error(`${name} must be a POSIX time in milliseconds, got ${time}`);
    }
  }
  if (!(startTime < endTime)) {
    throw new Error(`startTime (${startTime}) must be before endTime (${endTime})`);
  }
  if (!(startTime <= cliffTime && cliffTime <= endTime)) {
    throw new Error(
      `cliffTime (${cliffTime}) must lie inside [startTime, endTime] ` +
        `(${startTime}..${endTime}); a cliff outside makes the lock unspendable`,
    );
  }
  if (!(endTime < recoveryTime)) {
    throw new Error(`recoveryTime (${recoveryTime}) must be after endTime (${endTime})`);
  }
  if (schedule.assets.length === 0) {
    throw new Error("A vesting schedule must lock at least one asset");
  }
  const assets = sortBundle(
    schedule.assets.map((asset) => ({
      policyId: asset.policyId.toLowerCase(),
      assetName: asset.assetName.toLowerCase(),
      total: asset.total,
    })),
  );
  assets.forEach((asset, index) => {
    if (asset.policyId !== "" && !HASH_HEX.test(asset.policyId)) {
      throw new Error(
        `asset policyId must be empty (ada) or 28 bytes of hex, got "${asset.policyId}"`,
      );
    }
    if (asset.policyId === "" && asset.assetName !== "") {
      throw new Error("The ada asset must have an empty asset name");
    }
    if (!EVEN_HEX.test(asset.assetName) || asset.assetName.length > 64) {
      throw new Error(
        `asset name must be even-length hex of at most 32 bytes, got "${asset.assetName}"`,
      );
    }
    if (asset.total <= 0n) {
      throw new Error(`asset ${assetUnit(asset)} total must be positive, got ${asset.total}`);
    }
    const previous = assets[index - 1];
    if (
      previous &&
      previous.policyId === asset.policyId &&
      previous.assetName === asset.assetName
    ) {
      throw new Error(`duplicate asset in bundle: ${assetUnit(asset)}`);
    }
  });
  return { ...schedule, assets };
}

/**
 * Quantity claimable by `now`: 0 before the cliff, the accrued linear
 * amount from the cliff on, the full total at/after the end. Floored —
 * the exact mirror of the validator's `vested_quantity`.
 */
export function vestedQuantity(total, startTime, cliffTime, endTime, now) {
  if (now < cliffTime) return 0n;
  if (now >= endTime) return total;
  return (total * BigInt(now - startTime)) / BigInt(endTime - startTime);
}

/** Per-unit amount the beneficiary can take from a position right now. */
export function claimableNow(position, now) {
  const { schedule, amounts } = position;
  const claimable = {};
  for (const asset of schedule.assets) {
    const unit = assetUnit(asset);
    const held = amounts[unit] ?? 0n;
    const alreadyClaimed = asset.total > held ? asset.total - held : 0n;
    const vested = vestedQuantity(
      asset.total,
      schedule.startTime,
      schedule.cliffTime,
      schedule.endTime,
      now,
    );
    claimable[unit] = vested > alreadyClaimed ? vested - alreadyClaimed : 0n;
  }
  return claimable;
}

/** Schedule phase at `now`, for display. */
export function schedulePhase(schedule, now) {
  if (now < schedule.cliffTime) return "cliff";
  if (now < schedule.endTime) return "vesting";
  if (now <= schedule.recoveryTime) return "vested";
  return "recoverable";
}

/** Vested fraction 0..1 at `now` (0 before cliff, 1 at/after end). */
export function vestedFraction(schedule, now) {
  if (now < schedule.cliffTime) return 0;
  if (now >= schedule.endTime) return 1;
  return (now - schedule.startTime) / (schedule.endTime - schedule.startTime);
}

/** "3d 4h", "2h 5m", "45s" — coarse countdown text. */
export function countdownText(targetMs, now) {
  const seconds = Math.max(0, Math.floor((targetMs - now) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/** Parse a token unit input: "lovelace" or policyId+assetNameHex. */
export function parseAssetUnit(unit) {
  const trimmed = unit.trim().toLowerCase();
  if (trimmed === "lovelace" || trimmed === "ada" || trimmed === "") {
    return { policyId: "", assetName: "" };
  }
  if (!/^[0-9a-f]+$/.test(trimmed) || trimmed.length < 56 || trimmed.length % 2 !== 0) {
    throw new Error(
      "Asset unit must be \"lovelace\" or policyId (56 hex) + asset name hex",
    );
  }
  return { policyId: trimmed.slice(0, 56), assetName: trimmed.slice(56) };
}
