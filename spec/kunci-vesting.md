# KUNCI — cliff vesting specification

**Lock it. Vest it. Claim it.**

KUNCI is a token-vesting dApp on Cardano for token launches and airdrop
campaigns: a project locks tokens (team allocation, airdrop pool) in a
vesting contract, the tokens unlock linearly over time behind a cliff, and
the beneficiary claims from a dashboard.

## Basis

Fork of IOG contracts-library **linear vesting**
(`contracts_library/vesting/linear`, contracts-library-aiken v0.1.0), using
the library's supported fork path. The library spec describes its schedule
as "pure linear, no cliff" and names a cliff as a future additive change;
KUNCI implements that change in `on-chain/lib/cliff_vesting.ak`, with a thin
spending validator in `on-chain/validators/kunci_vesting.ak`.

## Datum

Immutable, inline (CIP-32). Times are POSIX milliseconds.

| Field | Meaning |
|---|---|
| `beneficiary` | Credential that may claim (key signs, or script is invoked) |
| `locker` | Credential that may recover the remainder after `recovery_time` |
| `vesting` | Bundle: list of `(policy, name, total)`, keys strictly ascending, totals ≥ 0 |
| `start_time` | Accrual starts |
| `cliff_time` | Nothing claimable before this; accrued amount unlocks here |
| `end_time` | Fully vested |
| `recovery_time` | Locker may recover the remainder after this |

Well-formed schedule: `start_time < end_time < recovery_time` and
`start_time <= cliff_time <= end_time`. A datum outside this is unspendable
on both actions; lock builders must reject it before locking.

## Vested amount

```
vested(total, start, cliff, end, now) =
  0                                        if now < cliff
  total                                    if now >= end
  floor(total * (now - start)/(end-start)) otherwise
```

At `now == cliff` the full amount accrued since `start_time` unlocks at
once; after that, vesting is linear to `end_time`. Flooring guarantees the
contract never over-releases.

## Actions

- **Claim** (beneficiary): withdraw up to the currently vested amount.
  `now` is the finite lower bound of the transaction validity range. Before
  `end_time`, every spent instance must leave a clean continuing output at
  the same full address with the identical datum, independently holding the
  full per-asset remainder (`total - vested(now)`); k inputs sharing
  address+datum require k separate continuations (anti double-satisfaction,
  anti-merge). Before the cliff the remainder is the whole bundle, so a
  claim can take nothing. At/after `end_time` no continuation is required.
- **Cancel** (locker): recover whatever remains, only when the validity
  lower bound is strictly after `recovery_time`. No continuation required.

## Invariants (inherited from the library, preserved)

1. Only the beneficiary can claim; only the locker can cancel.
2. Never over-release: continuations always hold `total - vested(now)`.
3. Datum is immutable across continuations.
4. Continuations are clean: only ada + listed assets, no reference script.
5. Instance count cannot shrink (no merging schedules).
6. Cancel cannot happen at or before `recovery_time`.

## Tests

Unit tests in `on-chain/lib/cliff_vesting.test.ak` cover: zero before cliff,
accrued unlock at cliff, linear after cliff, full at/after end, cliff at
start/end edges, flooring, claim before/at/after cliff, overclaim rejection,
non-beneficiary rejection, cliff out of range (both actions), merge
rejection, two-instance batching, and cancel timing/authorization.

## Status

- [x] On-chain cliff vesting + unit tests (`just test-on-chain`)
- [x] Off-chain builders (lock/claim/cancel with cliff validation,
      `off-chain/src/vesting.ts`, `just test-off-chain`)
- [x] Frontend dashboard (create, schedules, claim, cancel;
      `just frontend`, provider key via `frontend/.env`)
- [ ] Preprod deployment (script address + demo token policy in README)
- [ ] Devnet e2e (`just test-integration`, needs Docker)
