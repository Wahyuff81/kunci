use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use cliff_vesting.{
  VestedAsset, VestingDatum, validate_cancel, validate_claim, vested_quantity,
}

// ----------------------------------------------------------------- fixtures

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const stranger_key = #"55555555555555555555555555555555555555555555555555555555"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// 100 lovelace over [start 1000, end 2000], cliff 1500, recovery 3000.
fn datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [VestedAsset { policy: "", name: "", total: 100 }],
    start_time: 1000,
    cliff_time: 1500,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn input_with(d: VestingDatum, value: Assets, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: index,
    },
    output: Output {
      address: from_script(own_script),
      value,
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn output_with(d: VestingDatum, value: Assets) -> Output {
  Output {
    address: from_script(own_script),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn tx_at(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

// ------------------------------------------------------- vested_quantity

test vested_zero_before_cliff() {
  vested_quantity(100, 1000, 1500, 2000, 1000) == 0 && vested_quantity(
    100,
    1000,
    1500,
    2000,
    1499,
  ) == 0
}

test vested_accrued_unlocks_at_cliff() {
  // At the cliff, everything accrued since start (half the schedule) unlocks.
  vested_quantity(100, 1000, 1500, 2000, 1500) == 50
}

test vested_linear_after_cliff() {
  vested_quantity(100, 1000, 1500, 2000, 1750) == 75
}

test vested_full_at_and_after_end() {
  vested_quantity(100, 1000, 1500, 2000, 2000) == 100 && vested_quantity(
    100,
    1000,
    1500,
    2000,
    2500,
  ) == 100
}

test vested_cliff_at_start_is_plain_linear() {
  vested_quantity(100, 1000, 1000, 2000, 1000) == 0 && vested_quantity(
    100,
    1000,
    1000,
    2000,
    1500,
  ) == 50
}

test vested_cliff_at_end_unlocks_everything_at_end() {
  vested_quantity(100, 1000, 2000, 2000, 1999) == 0 && vested_quantity(
    100,
    1000,
    2000,
    2000,
    2000,
  ) == 100
}

test vested_floors_never_over_releases() {
  // 10 over [0, 3] with cliff 0: at t=1 exactly 3 (floor of 3.33).
  vested_quantity(10, 0, 0, 3, 1) == 3
}

// ------------------------------------------------------------------- claim

test claim_before_cliff_must_keep_everything() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(
    1499,
    [input],
    [output_with(datum(), assets.from_lovelace(100))],
    [beneficiary_key],
  )
  validate_claim(datum(), input.output, tx)
}

test claim_before_cliff_cannot_take_anything() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(
    1499,
    [input],
    [output_with(datum(), assets.from_lovelace(99))],
    [beneficiary_key],
  )
  validate_claim(datum(), input.output, tx)
}

test claim_at_cliff_takes_accrued_half() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(50))],
    [beneficiary_key],
  )
  validate_claim(datum(), input.output, tx)
}

test claim_at_cliff_cannot_overclaim() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(49))],
    [beneficiary_key],
  )
  validate_claim(datum(), input.output, tx)
}

test claim_mid_schedule_linear() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(
    1750,
    [input],
    [output_with(datum(), assets.from_lovelace(25))],
    [beneficiary_key],
  )
  validate_claim(datum(), input.output, tx)
}

test full_claim_at_end_needs_no_continuation() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(2000, [input], [], [beneficiary_key])
  validate_claim(datum(), input.output, tx)
}

test claim_by_non_beneficiary_fails() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(50))],
    [stranger_key],
  )
  validate_claim(datum(), input.output, tx)
}

test claim_cliff_before_start_unspendable() fail {
  let d = VestingDatum { ..datum(), cliff_time: 999 }
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_at(2000, [input], [], [beneficiary_key])
  validate_claim(d, input.output, tx)
}

test claim_cliff_after_end_unspendable() fail {
  let d = VestingDatum { ..datum(), cliff_time: 2001 }
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_at(2000, [input], [], [beneficiary_key])
  validate_claim(d, input.output, tx)
}

test merge_two_instances_into_one_continuation_fails() fail {
  // Two inputs, same datum, ONE continuation: merging would let a later
  // spend sweep the other instance's remainder. Must be rejected.
  let input0 = input_with(datum(), assets.from_lovelace(100), 0)
  let input1 = input_with(datum(), assets.from_lovelace(100), 1)
  let tx = tx_at(
    1500,
    [input0, input1],
    [output_with(datum(), assets.from_lovelace(50))],
    [beneficiary_key],
  )
  validate_claim(datum(), input0.output, tx)
}

test two_instances_two_continuations_ok() {
  let input0 = input_with(datum(), assets.from_lovelace(100), 0)
  let input1 = input_with(datum(), assets.from_lovelace(100), 1)
  let tx = tx_at(
    1500,
    [input0, input1],
    [
      output_with(datum(), assets.from_lovelace(50)),
      output_with(datum(), assets.from_lovelace(50)),
    ],
    [beneficiary_key],
  )
  validate_claim(datum(), input0.output, tx) && validate_claim(
    datum(),
    input1.output,
    tx,
  )
}

// ------------------------------------------------------------------ cancel

test cancel_after_recovery_ok() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(3001, [input], [], [locker_key])
  validate_cancel(datum(), tx)
}

test cancel_at_recovery_time_fails() fail {
  // Lower bound must be strictly after recovery_time.
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(3000, [input], [], [locker_key])
  validate_cancel(datum(), tx)
}

test cancel_before_recovery_fails() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(2500, [input], [], [locker_key])
  validate_cancel(datum(), tx)
}

test cancel_by_non_locker_fails() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_at(3001, [input], [], [beneficiary_key])
  validate_cancel(datum(), tx)
}

test cancel_cliff_out_of_range_unspendable() fail {
  let d = VestingDatum { ..datum(), cliff_time: 2001 }
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_at(3001, [input], [], [locker_key])
  validate_cancel(d, tx)
}
