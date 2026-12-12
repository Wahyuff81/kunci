import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  type NetworkInput,
  output,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  bundledBlueprint,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
} from "./contract.js";
import { chainTime } from "./settings.js";

// KUNCI cliff vesting — off-chain bindings for the `kunci_vesting` validator
// (on-chain/lib/cliff_vesting.ak, spec in ../../spec/kunci-vesting.md).
//
// The validator does not validate locks: a malformed datum is simply
// unspendable, so the builder is the safety net. Every lock built here is
// checked first (schedule order, cliff inside [start, end], bundle keys
// strictly ascending, positive totals), and claim/cancel re-check the datum
// they spend before building.
//
// Like ./contract.ts this module has no Node-only dependencies, so a browser
// frontend can import it. The validator comes from the bundled blueprint.

/** A payment credential: a key hash (signs) or a script hash (is invoked). */
export type Credential =
  | { kind: "key"; hash: string }
  | { kind: "script"; hash: string };

/**
 * One asset in a vesting bundle with the original total the schedule
 * releases. Ada is `{ policyId: "", assetName: "" }`; token asset names are
 * hex. `total` is in the asset's smallest unit (lovelace for ada).
 */
export type VestedAsset = {
  policyId: string;
  assetName: string;
  total: bigint;
};

/**
 * A vesting schedule — exactly the on-chain datum. Times are POSIX
 * milliseconds and must satisfy `startTime < endTime < recoveryTime` and
 * `startTime <= cliffTime <= endTime`.
 */
export type VestingSchedule = {
  beneficiary: Credential;
  locker: Credential;
  assets: VestedAsset[];
  startTime: number;
  /** Nothing is claimable before this; the accrued amount unlocks here. */
  cliffTime: number;
  endTime: number;
  /** After this, the locker may recover whatever remains. */
  recoveryTime: number;
};

/** A vesting UTxO found at the script address, with its decoded schedule. */
export type VestingPosition = {
  utxo: UTxO;
  schedule: VestingSchedule;
  /** Current amount per unit ("lovelace" or policyId+assetName) in the UTxO. */
  amounts: Record<string, bigint>;
};

/** How long a claim/cancel transaction stays valid after it is built. */
export const VESTING_TX_TTL_MS = 600_000;

/**
 * Lovelace floor for a lock/continuation output that carries vested ada:
 * below roughly this, the ledger's minimum-ada rule rejects the output.
 * Any excess over the vested remainder is a min-ada deposit, recovered at
 * full claim; it is never part of the protected remainder.
 */
export const MIN_OUTPUT_LOVELACE = 2_000_000n;

const HASH_HEX = /^[0-9a-f]{56}$/;
const EVEN_HEX = /^([0-9a-f]{2})*$/;

/** The unit key Mesh uses for an asset in values and UTxO amounts. */
export function assetUnit(asset: Pick<VestedAsset, "policyId" | "assetName">): string {
  return asset.policyId === "" ? "lovelace" : asset.policyId + asset.assetName;
}

/**
 * Sort a bundle into the datum's required key order: strictly ascending by
 * (policyId, assetName), byte-wise. Lowercase even-length hex sorts the same
 * lexicographically as the bytes it encodes.
 */
export function sortBundle(assets: VestedAsset[]): VestedAsset[] {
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
 * Reject a schedule the validator would make unspendable (or that locks
 * nothing). Throws with the first problem found; returns the schedule with
 * its bundle sorted into datum order.
 */
export function validateSchedule(schedule: VestingSchedule): VestingSchedule {
  const { beneficiary, locker, startTime, cliffTime, endTime, recoveryTime } =
    schedule;
  for (const [role, credential] of [
    ["beneficiary", beneficiary],
    ["locker", locker],
  ] as const) {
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
  ] as const) {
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
    throw new Error(
      `recoveryTime (${recoveryTime}) must be after endTime (${endTime})`,
    );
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
  for (const [index, asset] of assets.entries()) {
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
      throw new Error(
        `asset ${assetUnit(asset)} total must be positive, got ${asset.total}`,
      );
    }
    const previous = assets[index - 1];
    if (
      previous &&
      previous.policyId === asset.policyId &&
      previous.assetName === asset.assetName
    ) {
      throw new Error(`duplicate asset in bundle: ${assetUnit(asset)}`);
    }
  }
  return { ...schedule, assets };
}

/**
 * Quantity claimable by `now` under a cliff schedule — the exact mirror of
 * the validator's `vested_quantity`: 0 before the cliff, the accrued linear
 * amount from the cliff on, the full total at/after the end. Floored.
 */
export function vestedQuantity(
  total: bigint,
  startTime: number,
  cliffTime: number,
  endTime: number,
  now: number,
): bigint {
  if (now < cliffTime) return 0n;
  if (now >= endTime) return total;
  return (total * BigInt(now - startTime)) / BigInt(endTime - startTime);
}

/**
 * What the beneficiary can take from a position right now, per unit: the
 * vested amount minus what earlier claims already took (the difference
 * between the original total and what the UTxO still holds).
 */
export function claimableNow(
  position: Pick<VestingPosition, "schedule" | "amounts">,
  now: number,
): Record<string, bigint> {
  const { schedule, amounts } = position;
  const claimable: Record<string, bigint> = {};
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

function credentialData(credential: Credential): Data {
  return credential.kind === "key"
    ? mConStr0([credential.hash])
    : mConStr1([credential.hash]);
}

/** A schedule as the inline datum the validator expects (CIP-32). */
export function scheduleDatum(schedule: VestingSchedule): Data {
  const { beneficiary, locker, assets, startTime, cliffTime, endTime, recoveryTime } =
    validateSchedule(schedule);
  return mConStr0([
    credentialData(beneficiary),
    credentialData(locker),
    assets.map((asset) => mConStr0([asset.policyId, asset.assetName, asset.total])),
    startTime,
    cliffTime,
    endTime,
    recoveryTime,
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodeCredential(value: PlutusJson | undefined, role: string): Credential {
  const index = constrIndex(value);
  const hash = value?.fields?.[0]?.bytes;
  if ((index !== 0 && index !== 1) || typeof hash !== "string") {
    throw new Error(`Vesting datum ${role} is not a credential`);
  }
  return { kind: index === 0 ? "key" : "script", hash };
}

function decodeInt(value: PlutusJson | undefined, field: string): number {
  if (value?.int === undefined) throw new Error(`Vesting datum ${field} is not an integer`);
  return Number(value.int);
}

/** Decode a vesting inline datum (CBOR hex) back into a schedule. */
export function decodeSchedule(datumCbor: string): VestingSchedule {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const fields = json.fields ?? [];
  if (constrIndex(json) !== 0 || fields.length !== 7) {
    throw new Error("Datum is not a KUNCI VestingDatum");
  }
  const bundle = fields[2]?.list;
  if (!bundle) throw new Error("Vesting datum bundle is not a list");
  const assets = bundle.map((entry) => {
    const [policy, name, total] = entry.fields ?? [];
    if (
      constrIndex(entry) !== 0 ||
      typeof policy?.bytes !== "string" ||
      typeof name?.bytes !== "string" ||
      total?.int === undefined
    ) {
      throw new Error("Vesting datum bundle entry is malformed");
    }
    return {
      policyId: policy.bytes,
      assetName: name.bytes,
      total: BigInt(total.int),
    };
  });
  return {
    beneficiary: decodeCredential(fields[0], "beneficiary"),
    locker: decodeCredential(fields[1], "locker"),
    assets,
    startTime: decodeInt(fields[3], "start_time"),
    cliffTime: decodeInt(fields[4], "cliff_time"),
    endTime: decodeInt(fields[5], "end_time"),
    recoveryTime: decodeInt(fields[6], "recovery_time"),
  };
}

/** The payment credential behind a bech32 address (key or script). */
export function credentialFromAddress(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  if (scriptHash) return { kind: "script", hash: scriptHash };
  throw new Error(`Address ${address} has no payment credential`);
}

/** The compiled `kunci_vesting` spend validator from the bundled blueprint. */
export function getVestingValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, "kunci_vesting.spend");
}

export type KunciVestingInput = {
  /** Reads chain state and submits; give the wallet the same provider. */
  provider: GiftCardProvider;
  /** "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
  /** The wallet that pays, gets change, and signs (locker or beneficiary). */
  wallet: TxWallet;
};

/**
 * Lock, claim, and cancel KUNCI cliff-vesting schedules. One instance per
 * wallet role: lock and cancel sign as the locker, claim as the beneficiary.
 * Every method returns the built, UNSIGNED transaction — `await built.sign()`
 * then `await built.submit()`.
 */
export class KunciVesting {
  /** The compiled validator (no parameters — one script for all schedules). */
  readonly scriptCode: string;
  readonly scriptHash: string;
  /** Enterprise script address every schedule locks at. */
  readonly scriptAddress: string;
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;

  constructor(input: KunciVestingInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.scriptCode = getVestingValidator();
    this.scriptAddress = this.builder.scriptAddress({
      code: this.scriptCode,
      version: LANGUAGE_VERSION,
    });
    // Blueprint compiledCode is CBOR-wrapped; the address derivation unwraps
    // it, so read the hash back from the address rather than hashing raw code.
    this.scriptHash = deserializeAddress(this.scriptAddress).scriptHash;
  }

  /**
   * Lock a schedule's bundle at the script address with its inline datum.
   * The schedule is validated first — a cliff outside [start, end] or a
   * malformed bundle throws instead of locking funds forever. When the
   * bundle has no ada asset, the output carries the minimum lovelace the
   * ledger requires (a deposit the beneficiary recovers at full claim);
   * when it does, that lovelace is the vested ada itself.
   */
  lock = async (schedule: VestingSchedule): Promise<BuiltTx> => {
    const checked = validateSchedule(schedule);
    const value: Record<string, bigint> = {};
    for (const asset of checked.assets) value[assetUnit(asset)] = asset.total;
    if (value.lovelace !== undefined && value.lovelace < MIN_OUTPUT_LOVELACE) {
      value.lovelace = MIN_OUTPUT_LOVELACE;
    }
    return this.builder.build(
      [
        output({
          address: this.scriptAddress,
          value,
          datum: { type: "inline", data: scheduleDatum(checked) },
          label: "vestingLock",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** Every vesting position currently sitting at the script address. */
  fetchPositions = async (): Promise<VestingPosition[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.scriptAddress);
    const positions: VestingPosition[] = [];
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      let schedule: VestingSchedule;
      try {
        schedule = decodeSchedule(utxo.output.plutusData);
      } catch {
        continue; // Someone else's datum at this address; not a KUNCI schedule.
      }
      const amounts: Record<string, bigint> = {};
      for (const amount of utxo.output.amount) {
        amounts[amount.unit] = BigInt(amount.quantity);
      }
      positions.push({ utxo, schedule, amounts });
    }
    return positions;
  };

  /**
   * Claim everything vested so far from one or more positions (batch claim:
   * the validator's instance-count rule gives each spent position its own
   * continuation). The wallet must be the beneficiary. Throws when nothing
   * is claimable yet — before the cliff, or already claimed up to now.
   * `now` defaults to the chain's latest block time; the validity lower
   * bound is that time, so the script's `now` is never earlier and the
   * continuations always hold at least the required remainder.
   */
  claim = async (positions: VestingPosition[], now?: number): Promise<BuiltTx> => {
    if (positions.length === 0) throw new Error("No positions to claim from");
    const validFrom = now ?? (await chainTime(this.provider));
    const parts = [];
    let totalClaimable = 0n;
    for (const [index, position] of positions.entries()) {
      const schedule = validateSchedule(position.schedule);
      const claimable = claimableNow(position, validFrom);
      for (const amount of Object.values(claimable)) totalClaimable += amount;
      parts.push(
        spend.plutus({
          utxo: position.utxo,
          script: { code: this.scriptCode, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) },
          label: `vestingClaim${index}`,
        }),
      );
      if (validFrom < schedule.endTime) {
        // Continuation: same address, identical datum, full remainder.
        const value: Record<string, bigint> = {};
        for (const asset of schedule.assets) {
          const remainder =
            asset.total -
            vestedQuantity(
              asset.total,
              schedule.startTime,
              schedule.cliffTime,
              schedule.endTime,
              validFrom,
            );
          if (remainder > 0n) value[assetUnit(asset)] = remainder;
        }
        if (value.lovelace !== undefined && value.lovelace < MIN_OUTPUT_LOVELACE) {
          value.lovelace = MIN_OUTPUT_LOVELACE;
        }
        parts.push(
          output({
            address: this.scriptAddress,
            value,
            datum: { type: "inline", data: scheduleDatum(schedule) },
            label: `vestingContinuation${index}`,
          }),
        );
      }
    }
    if (totalClaimable === 0n) {
      throw new Error(
        "Nothing is claimable yet (before the cliff, or already claimed up to now)",
      );
    }
    const beneficiary = positions[0]!.schedule.beneficiary;
    if (beneficiary.kind === "key") {
      parts.push(guard.pubKey({ keyHash: beneficiary.hash }));
    }
    parts.push(validity({ from: validFrom, until: validFrom + VESTING_TX_TTL_MS }));
    return this.builder.build(parts, { payer: this.wallet });
  };

  /**
   * Recover the remainder of one or more positions after their
   * `recoveryTime`. The wallet must be the locker. The validity lower bound
   * is `recoveryTime + 1` at the earliest, as the validator requires it to
   * be strictly after recovery.
   */
  cancel = async (positions: VestingPosition[], now?: number): Promise<BuiltTx> => {
    if (positions.length === 0) throw new Error("No positions to cancel");
    const chainNow = now ?? (await chainTime(this.provider));
    const parts = [];
    let validFrom = chainNow;
    for (const [index, position] of positions.entries()) {
      const schedule = validateSchedule(position.schedule);
      if (chainNow <= schedule.recoveryTime) {
        throw new Error(
          `Position ${index} cannot be cancelled until after recoveryTime ` +
            `(${new Date(schedule.recoveryTime).toISOString()})`,
        );
      }
      validFrom = Math.max(validFrom, schedule.recoveryTime + 1);
      parts.push(
        spend.plutus({
          utxo: position.utxo,
          script: { code: this.scriptCode, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          label: `vestingCancel${index}`,
        }),
      );
    }
    const locker = positions[0]!.schedule.locker;
    if (locker.kind === "key") parts.push(guard.pubKey({ keyHash: locker.hash }));
    parts.push(validity({ from: validFrom, until: validFrom + VESTING_TX_TTL_MS }));
    return this.builder.build(parts, { payer: this.wallet });
  };
}
