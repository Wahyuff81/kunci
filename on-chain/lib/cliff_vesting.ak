//// KUNCI — linear vesting with a cliff.
////
//// Forked from IOG's contracts-library linear vesting
//// (`contracts_library/vesting/linear`, contracts-library-aiken v0.1.0,
//// Apache-2.0), following the library's supported "fork: copy the module
//// and modify" path. The library spec calls a cliff "a future, additive
//// change"; this module is that change.
////
//// What changed relative to the library module:
////   * `VestingDatum` gains `cliff_time` (POSIX milliseconds).
////   * `vested_quantity` takes the cliff: nothing is claimable before
////     `cliff_time`; at the cliff the amount accrued since `start_time`
////     unlocks at once, then vesting continues linearly to `end_time`.
////   * Both actions reject a datum whose cliff is outside
////     `[start_time, end_time]` (unspendable, same treatment the library
////     gives a malformed schedule). Lock builders must reject it too.
////
//// Everything else is preserved verbatim from the library: beneficiary /
//// locker authorization (key or script credential), bundle well-formedness
//// (strictly ascending keys, non-negative totals), inline-datum-only inputs,
//// and instance-count-preserving continuations (anti double-satisfaction
//// and anti-merge: k inputs sharing address+datum need k separate clean
//// continuations, each independently holding the full remainder).

use aiken/collection/list
use aiken/interval.{Finite, is_entirely_after}
use aiken/primitive/bytearray
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Datum, InlineDatum, Input, Output, Transaction}
use contracts_library/authorization

/// One asset in a vesting bundle, paired with the **original** total quantity
/// that the schedule releases over its lifetime.
pub type VestedAsset {
  policy: PolicyId,
  name: AssetName,
  total: Int,
}

/// Immutable vesting state. Written once at lock time; every continuing output
/// must reproduce it verbatim. Times are POSIX **milliseconds** and must
/// satisfy `start_time < end_time < recovery_time` and
/// `start_time <= cliff_time <= end_time`.
pub type VestingDatum {
  /// Who may claim. A key authorizes by signing; a script by being invoked.
  beneficiary: Credential,
  /// Who may recover the remainder after `recovery_time`.
  locker: Credential,
  /// The original locked bundle and per-asset totals.
  vesting: List<VestedAsset>,
  start_time: Int,
  /// Nothing is claimable before this time; at the cliff, the amount accrued
  /// since `start_time` unlocks at once.
  cliff_time: Int,
  end_time: Int,
  /// After this time the `locker` may recover whatever remains.
  recovery_time: Int,
}

/// Actions on a vesting UTxO.
pub type VestingRedeemer {
  /// Beneficiary withdraws up to the currently-vested amount.
  Claim
  /// Locker recovers the remainder once `recovery_time` has passed.
  Cancel
}

/// Quantity of an asset claimable by `now` under a cliff schedule.
///
///   * `now < cliff`  -> 0 (accrual is locked until the cliff)
///   * `now >= end`   -> `total`
///   * otherwise      -> `floor(total * (now - start) / (end - start))`
///     (so at `now == cliff` the full amount accrued since `start` unlocks)
///
/// Floored, so it never over-releases, and non-decreasing in `now`.
/// Caller guarantees `start < end` and `start <= cliff <= end`.
pub fn vested_quantity(
  total: Int,
  start: Int,
  cliff: Int,
  end: Int,
  now: Int,
) -> Int {
  if now < cliff {
    0
  } else if now >= end {
    total
  } else {
    total * ( now - start ) / ( end - start )
  }
}

/// The schedule (including the cliff) is well-formed. The datum is untrusted
/// input, so both actions re-check rather than assume the locker behaved.
fn schedule_well_formed(datum: VestingDatum) -> Bool {
  datum.start_time < datum.end_time && datum.start_time <= datum.cliff_time && datum.cliff_time <= datum.end_time
}

/// Full validation of a `Claim`. `own_input` is the contract UTxO being spent
/// (its address gives this script's payment credential).
pub fn validate_claim(
  datum: VestingDatum,
  own_input: Output,
  tx: Transaction,
) -> Bool {
  let  
      Transaction {
        inputs,
        outputs,
        validity_range,
        extra_signatories,
        withdrawals,
        ..
      }
    = tx

  // The beneficiary credential must be satisfied.
  expect
    authorization.is_authorized(
      datum.beneficiary,
      extra_signatories,
      withdrawals,
    )

  expect schedule_well_formed(datum)
  expect bundle_well_formed(datum.vesting)

  // Read `now` as the finite lower bound of the validity range.
  expect Finite(now) = validity_range.lower_bound.bound_type

  // Only inline datums are accepted on the contract input.
  expect InlineDatum(_) = own_input.datum

  remainders_preserved(datum, own_input, inputs, outputs, now)
}

/// Full validation of a `Cancel`. After `recovery_time` the `locker` may
/// recover whatever remains; no continuing output is required.
pub fn validate_cancel(datum: VestingDatum, tx: Transaction) -> Bool {
  let Transaction { validity_range, extra_signatories, withdrawals, .. } = tx

  expect
    authorization.is_authorized(datum.locker, extra_signatories, withdrawals)

  // Recovery is always strictly after the end of vesting, so a malicious
  // locker cannot set it early and recover unvested funds. A cliff outside
  // [start, end] makes the datum unspendable on this path too.
  expect schedule_well_formed(datum)
  expect datum.end_time < datum.recovery_time

  // `now` (validity lower bound) must be strictly after recovery.
  is_entirely_after(validity_range, datum.recovery_time)
}

/// A vesting bundle is well-formed when its `(policy, name)` keys are strictly
/// ascending (byte-wise, policy first) and every `total` is non-negative.
pub fn bundle_well_formed(vesting: List<VestedAsset>) -> Bool {
  when vesting is {
    [] -> True
    [a] -> a.total >= 0
    [a, b, ..rest] ->
      a.total >= 0 && key_less_than(a, b) && bundle_well_formed([b, ..rest])
  }
}

fn key_less_than(a: VestedAsset, b: VestedAsset) -> Bool {
  when bytearray.compare(a.policy, b.policy) is {
    Less -> True
    Equal -> bytearray.compare(a.name, b.name) == Less
    Greater -> False
  }
}

fn same_instance(output: Output, address: Address, datum_data: Datum) -> Bool {
  output.address == address && output.datum == datum_data
}

fn shared_input_count(
  inputs: List<Input>,
  address: Address,
  datum_data: Datum,
) -> Int {
  list.count(
    inputs,
    fn(input) { same_instance(input.output, address, datum_data) },
  )
}

/// A continuation holds only ada and the assets listed in the bundle, and no
/// reference script.
fn is_clean(output: Output, vesting: List<VestedAsset>) -> Bool {
  output.reference_script == None && list.all(
    assets.flatten(output.value),
    fn(entry) {
      let (policy, name, _) = entry
      policy == assets.ada_policy_id || list.any(
        vesting,
        fn(asset) { asset.policy == policy && asset.name == name },
      )
    },
  )
}

/// Instance-count preservation (from the library): each of the k inputs
/// sharing address+datum needs its own clean continuation independently
/// holding the full per-asset remainder (`total - vested(now)`). Before the
/// cliff the remainder is the whole bundle, so a claim can take nothing.
/// At or after `end_time` everything has vested and no continuation is
/// required (full claim).
fn remainders_preserved(
  datum: VestingDatum,
  own_input: Output,
  inputs: List<Input>,
  outputs: List<Output>,
  now: Int,
) -> Bool {
  let k = shared_input_count(inputs, own_input.address, own_input.datum)

  let continuations = list.filter(
    outputs,
    fn(output) { same_instance(output, own_input.address, own_input.datum) },
  )

  let holds_full_remainder = fn(output: Output) {
    is_clean(output, datum.vesting) && list.all(
      datum.vesting,
      fn(asset) {
        let required = asset.total - vested_quantity(
          asset.total,
          datum.start_time,
          datum.cliff_time,
          datum.end_time,
          now,
        )
        assets.quantity_of(output.value, asset.policy, asset.name) >= required
      },
    )
  }

  if now >= datum.end_time {
    True
  } else {
    list.length(continuations) >= k && list.all(
      continuations,
      holds_full_remainder,
    )
  }
}
