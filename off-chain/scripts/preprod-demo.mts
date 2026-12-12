// KUNCI preprod demo: mint demo token -> lock -> claim (after cliff) -> cancel.
// Throwaway testnet wallet only. Mnemonic lives in off-chain/.env (gitignored).
// Provider: Koios preprod (keyless). Run: npx tsx scripts/preprod-demo.mts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  ForgeScript,
  generateMnemonic,
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
} from "@meshsdk/core";
import {
  credentialFromAddress,
  KunciVesting,
} from "../src/vesting.js";

const ENV_PATH = new URL("../.env", import.meta.url).pathname;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function loadOrCreateMnemonic(): string[] {
  if (existsSync(ENV_PATH)) {
    const m = readFileSync(ENV_PATH, "utf8").match(/^MNEMONIC=(.+)$/m);
    if (m) return m[1].trim().split(/\s+/);
  }
  const words = generateMnemonic(256).trim().split(/\s+/);
  writeFileSync(
    ENV_PATH,
    `# KUNCI preprod throwaway testnet wallet (gitignored, never commit)\nMNEMONIC=${words.join(" ")}\n`,
    { mode: 0o600 },
  );
  console.log("Created new throwaway testnet wallet -> off-chain/.env");
  return words;
}

const provider = new KoiosProvider("preprod");
const wallet = new MeshWallet({
  networkId: 0,
  fetcher: provider,
  submitter: provider,
  key: { type: "mnemonic", words: loadOrCreateMnemonic() },
});
await wallet.init();
const address = await wallet.getChangeAddress();
console.log("WALLET_ADDRESS", address);

const utxos = await provider.fetchAddressUTxOs(address);
const lovelace = utxos.reduce(
  (s, u) =>
    s +
    BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0),
  0n,
);
console.log("BALANCE_LOVELACE", lovelace.toString(), "UTXOS", utxos.length);
if (lovelace < 20_000_000n) {
  console.log("NEED_FAUCET: fund this address with preprod tADA, then re-run.");
  process.exit(2);
}

async function waitTx(txHash: string, label: string) {
  for (let i = 0; i < 60; i++) {
    const us = await provider.fetchUTxOs(txHash).catch(() => []);
    if (us.length > 0) {
      console.log(label, "confirmed", txHash);
      return;
    }
    await sleep(10_000);
  }
  throw new Error(`${label} tx ${txHash} not confirmed in 10 min`);
}

// Split a pure-ADA collateral UTxO if needed.
const hasCollateral = utxos.some(
  (u) =>
    u.output.amount.length === 1 &&
    BigInt(u.output.amount[0].quantity) >= 5_000_000n &&
    BigInt(u.output.amount[0].quantity) <= 20_000_000n,
);
if (!hasCollateral) {
  const tx = new MeshTxBuilder({ fetcher: provider, submitter: provider });
  const unsigned = await tx
    .txOut(address, [{ unit: "lovelace", quantity: "10000000" }])
    .changeAddress(address)
    .selectUtxosFrom(await wallet.getUtxos())
    .complete();
  const signed = await wallet.signTx(unsigned);
  const hash = await wallet.submitTx(signed);
  await waitTx(hash, "COLLATERAL_SPLIT_TX");
}

// Mint 1000 KUNCI demo tokens (native one-signature policy).
const forgeScript = ForgeScript.withOneSignature(address);
const tokenNameHex = Buffer.from("KUNCI").toString("hex");
const { resolveScriptHash } = await import("@meshsdk/core");
const policyId = resolveScriptHash(forgeScript);
const mintTx = new MeshTxBuilder({ fetcher: provider, submitter: provider });
const mintUnsigned = await mintTx
  .mint("1000", policyId, tokenNameHex)
  .mintingScript(forgeScript)
  .changeAddress(address)
  .selectUtxosFrom(await wallet.getUtxos())
  .complete();
const mintHash = await wallet.submitTx(await wallet.signTx(mintUnsigned));
await waitTx(mintHash, "MINT_TX");
console.log("POLICY_ID", policyId);

const vesting = new KunciVesting({ provider, network: "preprod", wallet });
console.log("SCRIPT_ADDRESS", vesting.scriptAddress);
console.log("SCRIPT_HASH", vesting.scriptHash);

const now = Date.now();
const cred = credentialFromAddress(address);
const schedule = {
  beneficiary: cred,
  locker: cred,
  assets: [
    { policyId: "", assetName: "", total: 2_000_000n },
    { policyId, assetName: tokenNameHex, total: 1000n },
  ],
  startTime: now,
  cliffTime: now + 90_000,
  endTime: now + 360_000,
  recoveryTime: now + 420_000,
};
const lockBuilt = await vesting.lock(schedule);
await lockBuilt.sign();
await lockBuilt.submit();
await waitTx(lockBuilt.txHash, "LOCK_TX");
console.log("SCHEDULE", JSON.stringify({ ...schedule, assets: schedule.assets.map(a=>({...a,total:a.total.toString()})) }));

console.log("Waiting for cliff (+90s)...");
await sleep(Math.max(0, schedule.cliffTime + 20_000 - Date.now()));
let positions = (await vesting.fetchPositions()).filter(
  (p) => p.utxo.input.txHash === lockBuilt.txHash,
);
if (!positions.length) throw new Error("lock position not found");
const claimBuilt = await vesting.claim(positions);
await claimBuilt.sign();
await claimBuilt.submit();
await waitTx(claimBuilt.txHash, "CLAIM_TX");

console.log("Waiting for recoveryTime (+420s)...");
await sleep(Math.max(0, schedule.recoveryTime + 20_000 - Date.now()));
positions = (await vesting.fetchPositions()).filter(
  (p) => p.schedule.cliffTime === schedule.cliffTime,
);
if (!positions.length) throw new Error("continuation position not found");
const cancelBuilt = await vesting.cancel(positions);
await cancelBuilt.sign();
await cancelBuilt.submit();
await waitTx(cancelBuilt.txHash, "CANCEL_TX");
console.log("DEMO_DONE");
