# KUNCI frontend

Static dashboard for the KUNCI cliff-vesting protocol: connect a CIP-30
wallet, create a vesting schedule, watch it unlock behind its cliff, claim
as beneficiary, recover as locker after `recovery_time`.

## Run it (one command)

From the repo root:

```bash
just build-on-chain   # once, so blueprint/plutus.json exists
just frontend         # http://localhost:3000
```

## Provider key

The dashboard talks to preprod through a Blockfrost-compatible provider.
Copy `.env.example` to `.env` in this directory and set one of:

- `BLOCKFROST_PROJECT_ID` — a Blockfrost (or Demeter) preprod project ID, or
- `PROVIDER_URL` — a full Blockfrost-compatible base URL.

You can also paste the key in the page; it is kept in your browser's
localStorage only. When a local devnet is running (`just -f devnet/Justfile
dev` writes `INDEXER_URL` into the shared `../.env`), the dashboard uses the
devnet and no key is needed.

## How it is built

Zero npm dependencies. `server.mjs` (plain Node) serves `public/`, injects
runtime config at `/config.js`, and serves the on-chain blueprint at
`/blueprint.json` — the frontend binds to the validator through the
blueprint, never to on-chain source. MeshJS loads in the browser from a
pinned CDN build (`@meshsdk/core@2.0.1`, the same version the off-chain
component pins). Pure schedule logic (validation, vested amounts) lives in
`public/vesting-logic.js`, mirrors `off-chain/src/vesting.ts`, and is
unit-tested with `just -f frontend/Justfile test`.
