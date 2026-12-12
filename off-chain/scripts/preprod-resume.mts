// Resume KUNCI preprod demo: claim + cancel the existing lock position.
// Throwaway testnet wallet only. Mnemonic lives in off-chain/.env (gitignored).
import { readFileSync } from "node:fs";
import { KoiosProvider, MeshWallet } from "@meshsdk/core";
import { KunciVesting } from "../src/vesting.js";

const LOCK_TX =
  "1a00c00e249da0e7123c84e0c669ea82b302e04c6203c2ad273a10ff8c0a8024";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const env = readFileSync(new URL("../.env", import.meta.url), "utf8");
const words = env.match(/^MNEMONIC=(.+)$/m)![1].trim().split(/\s+/);

const provider = new KoiosProvider("preprod");
const wallet = new MeshWallet({
  networkId: 0,
  fetcher: provider,
  submitter: provider,
  key: { type: "mnemonic", words },
});
await wallet.init();
console.log("WALLET_ADDRESS", await wallet.getChangeAddress());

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

const vesting = new KunciVesting({ provider, network: "preprod", wallet });
console.log("SCRIPT_ADDRESS", vesting.scriptAddress);

let positions = (await vesting.fetchPositions()).filter(
  (p) => p.utxo.input.txHash === LOCK_TX,
);
if (!positions.length) throw new Error("lock position not found");
const schedule = positions[0].schedule;
console.log("SCHEDULE", JSON.stringify(schedule, (_, v) =>
  typeof v === "bigint" ? v.toString() : v));

const claimBuilt = await vesting.claim(positions);
await claimBuilt.sign();
await claimBuilt.submit();
await waitTx(claimBuilt.txHash, "CLAIM_TX");

const waitMs = schedule.recoveryTime + 20_000 - Date.now();
if (waitMs > 0) {
  console.log(`Waiting for recoveryTime (${Math.ceil(waitMs / 1000)}s)...`);
  await sleep(waitMs);
}
positions = (await vesting.fetchPositions()).filter(
  (p) => p.schedule.cliffTime === schedule.cliffTime,
);
if (!positions.length) throw new Error("continuation position not found");
const cancelBuilt = await vesting.cancel(positions);
await cancelBuilt.sign();
await cancelBuilt.submit();
await waitTx(cancelBuilt.txHash, "CANCEL_TX");
console.log("DEMO_DONE");
