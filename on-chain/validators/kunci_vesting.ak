//// KUNCI vesting spending validator — thin wrapper over `cliff_vesting`
//// (the cliff fork of contracts-library linear vesting). All validation
//// logic lives in the library module so it can be unit-tested directly.

use aiken/collection/list
use cardano/transaction.{OutputReference, Transaction}
use cliff_vesting.{
  Cancel, Claim, VestingDatum, VestingRedeemer, validate_cancel, validate_claim,
}

validator kunci_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = tx.inputs
          |> list.find(fn(input) { input.output_reference == own_ref })
        validate_claim(datum, own_input.output, tx)
      }
      Cancel -> validate_cancel(datum, tx)
    }
  }

  else(_) {
    fail
  }
}
