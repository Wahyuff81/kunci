// KUNCI dashboard — CIP-30 wallet + MeshJS TxBuilder against preprod
// (or a local devnet when INDEXER_URL is set). Transaction construction
// mirrors off-chain/src/vesting.ts; pure schedule logic lives in
// ./vesting-logic.js and is unit-tested with plain Node.

import {
  assetUnit,
  claimableNow,
  countdownText,
  MIN_OUTPUT_LOVELACE,
  parseAssetUnit,
  schedulePhase,
  validateSchedule,
  vestedFraction,
  vestedQuantity,
  VESTING_TX_TTL_MS,
} from "./vesting-logic.js";

const config = window.KUNCI_CONFIG || { network: "preprod" };
const $ = (id) => document.getElementById(id);
const logEl = $("log");

function log(message) {
  logEl.textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

let mesh = null; // @meshsdk/core, loaded lazily so the page renders without it
let wallet = null;
let walletAddress = "";
let provider = null;
let scriptCode = "";
let scriptAddress = "";
let positions = [];

async function loadMesh() {
  if (mesh) return mesh;
  mesh = await import("@meshsdk/core");
  return mesh;
}

function providerSettings() {
  return {
    projectId:
      config.blockfrostProjectId || localStorage.getItem("kunci.projectId") || "",
    providerUrl: config.providerUrl || localStorage.getItem("kunci.providerUrl") || "",
    indexerUrl: config.indexerUrl || "",
  };
}

async function makeProvider() {
  const { BlockfrostProvider, KoiosProvider, YaciProvider } = await loadMesh();
  const settings = providerSettings();
  if (settings.indexerUrl) return new YaciProvider(settings.indexerUrl);
  if (settings.providerUrl) return new BlockfrostProvider(settings.providerUrl);
  if (settings.projectId) return new BlockfrostProvider(settings.projectId);
  // Keyless fallback: public Koios API for the testnets, so the dashboard
  // works on preprod/preview with no provider key at all.
  if (config.network === "preprod" || config.network === "preview") {
    return new KoiosProvider(`https://${config.network}.koios.rest/api/v1`);
  }
  return null;
}

function refreshProviderUi() {
  const settings = providerSettings();
  const configured = settings.indexerUrl || settings.providerUrl || settings.projectId;
  const koiosFallback = !configured && (config.network === "preprod" || config.network === "preview");
  $("providerStatus").textContent = configured
    ? `Provider configured (${settings.indexerUrl ? "local devnet indexer" : settings.providerUrl ? "custom base URL" : "project ID"}), network ${config.network}.`
    : koiosFallback
      ? `Provider: public Koios API (keyless), network ${config.network}. Paste a Blockfrost/Demeter key below to override.`
      : "No provider configured yet — paste a preprod Blockfrost/Demeter key below.";
  $("providerForm").hidden = Boolean(configured);
}

async function loadBlueprint() {
  const response = await fetch("/blueprint.json");
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `blueprint fetch failed (${response.status})`);
  }
  const blueprint = await response.json();
  const validator = blueprint.validators.find((v) =>
    v.title.endsWith(".kunci_vesting.spend"),
  );
  if (!validator) throw new Error("kunci_vesting.spend not in blueprint");
  scriptCode = validator.compiledCode;
  const { TxBuilder, deserializeAddress } = await loadMesh();
  const builder = new TxBuilder({ network: config.network });
  scriptAddress = builder.scriptAddress({ code: scriptCode, version: "V3" });
  const hash = deserializeAddress(scriptAddress).scriptHash;
  $("scriptBadge").textContent = `script: ${hash.slice(0, 12)}…`;
  log(`Validator loaded. Script address ${scriptAddress}`);
}

// --- datum encode/decode (mirror of off-chain/src/vesting.ts) ---

function credentialData(credential) {
  return credential.kind === "key"
    ? mesh.mConStr0([credential.hash])
    : mesh.mConStr1([credential.hash]);
}

function scheduleDatum(schedule) {
  const checked = validateSchedule(schedule);
  return mesh.mConStr0([
    credentialData(checked.beneficiary),
    credentialData(checked.locker),
    checked.assets.map((a) => mesh.mConStr0([a.policyId, a.assetName, a.total])),
    checked.startTime,
    checked.cliffTime,
    checked.endTime,
    checked.recoveryTime,
  ]);
}

function decodeSchedule(datumCbor) {
  const json = mesh.deserializeDatum(datumCbor);
  const fields = json.fields || [];
  if (Number(json.constructor) !== 0 || fields.length !== 7) {
    throw new Error("not a VestingDatum");
  }
  const credential = (value) => ({
    kind: Number(value.constructor) === 0 ? "key" : "script",
    hash: value.fields[0].bytes,
  });
  return {
    beneficiary: credential(fields[0]),
    locker: credential(fields[1]),
    assets: fields[2].list.map((entry) => ({
      policyId: entry.fields[0].bytes,
      assetName: entry.fields[1].bytes,
      total: BigInt(entry.fields[2].int),
    })),
    startTime: Number(fields[3].int),
    cliffTime: Number(fields[4].int),
    endTime: Number(fields[5].int),
    recoveryTime: Number(fields[6].int),
  };
}

function credentialFromAddress(address) {
  const { pubKeyHash, scriptHash } = mesh.deserializeAddress(address);
  if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  if (scriptHash) return { kind: "script", hash: scriptHash };
  throw new Error(`Address ${address} has no payment credential`);
}

async function chainTime() {
  const block = await provider.get("blocks/latest");
  return Number(block.time) * 1000;
}

function builder() {
  return new mesh.TxBuilder({ network: config.network, provider });
}

async function signAndSubmit(built, label) {
  log(`${label}: built ${built.txHash}, waiting for wallet signature…`);
  await built.sign();
  const txHash = await built.submit();
  log(`${label}: submitted ${txHash}`);
  return txHash;
}

// --- actions ---

async function lock() {
  const beneficiary = credentialFromAddress($("beneficiary").value.trim());
  const locker = credentialFromAddress(walletAddress);
  const asset = { ...parseAssetUnit($("assetUnit").value), total: BigInt($("amount").value) };
  const schedule = validateSchedule({
    beneficiary,
    locker,
    assets: [asset],
    startTime: new Date($("startTime").value).getTime(),
    cliffTime: new Date($("cliffTime").value).getTime(),
    endTime: new Date($("endTime").value).getTime(),
    recoveryTime: new Date($("recoveryTime").value).getTime(),
  });
  const value = { [assetUnit(asset)]: asset.total };
  if (value.lovelace !== undefined && value.lovelace < MIN_OUTPUT_LOVELACE) {
    value.lovelace = MIN_OUTPUT_LOVELACE;
  }
  const built = await builder().build(
    [
      mesh.output({
        address: scriptAddress,
        value,
        datum: { type: "inline", data: scheduleDatum(schedule) },
        label: "vestingLock",
      }),
    ],
    { payer: wallet },
  );
  await signAndSubmit(built, "Lock");
  await refreshSchedules();
}

async function claim(position) {
  const validFrom = await chainTime();
  const schedule = validateSchedule(position.schedule);
  const claimable = claimableNow(position, validFrom);
  if (Object.values(claimable).every((amount) => amount === 0n)) {
    throw new Error("Nothing claimable yet (before cliff, or already claimed)");
  }
  const parts = [
    mesh.spend.plutus({
      utxo: position.utxo,
      script: { code: scriptCode, version: "V3" },
      redeemer: { data: mesh.mConStr0([]) },
      label: "vestingClaim",
    }),
  ];
  if (validFrom < schedule.endTime) {
    const value = {};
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
      mesh.output({
        address: scriptAddress,
        value,
        datum: { type: "inline", data: scheduleDatum(schedule) },
        label: "vestingContinuation",
      }),
    );
  }
  if (schedule.beneficiary.kind === "key") {
    parts.push(mesh.guard.pubKey({ keyHash: schedule.beneficiary.hash }));
  }
  parts.push(mesh.validity({ from: validFrom, until: validFrom + VESTING_TX_TTL_MS }));
  const built = await builder().build(parts, { payer: wallet });
  await signAndSubmit(built, "Claim");
  await refreshSchedules();
}

async function cancel(position) {
  const schedule = validateSchedule(position.schedule);
  const now = await chainTime();
  if (now <= schedule.recoveryTime) {
    throw new Error(
      `Cannot cancel until after recovery (${new Date(schedule.recoveryTime).toLocaleString()})`,
    );
  }
  const validFrom = Math.max(now, schedule.recoveryTime + 1);
  const parts = [
    mesh.spend.plutus({
      utxo: position.utxo,
      script: { code: scriptCode, version: "V3" },
      redeemer: { data: mesh.mConStr1([]) },
      label: "vestingCancel",
    }),
  ];
  if (schedule.locker.kind === "key") {
    parts.push(mesh.guard.pubKey({ keyHash: schedule.locker.hash }));
  }
  parts.push(mesh.validity({ from: validFrom, until: validFrom + VESTING_TX_TTL_MS }));
  const built = await builder().build(parts, { payer: wallet });
  await signAndSubmit(built, "Cancel");
  await refreshSchedules();
}

// --- schedules list ---

function formatAmount(unit, amount) {
  return unit === "lovelace"
    ? `${(Number(amount) / 1_000_000).toLocaleString()} ADA (${amount} lovelace)`
    : `${amount} of ${unit.slice(0, 12)}…`;
}

function renderSchedules() {
  const container = $("schedules");
  container.innerHTML = "";
  const now = Date.now();
  const myHash = walletAddress ? credentialFromAddress(walletAddress).hash : "";
  if (positions.length === 0) {
    $("schedulesStatus").textContent = "No vesting schedules at the script address yet.";
    return;
  }
  $("schedulesStatus").textContent = `${positions.length} schedule(s) at ${scriptAddress}`;
  for (const position of positions) {
    const { schedule } = position;
    const phase = schedulePhase(schedule, now);
    const claimable = claimableNow(position, now);
    const claimableText = Object.entries(claimable)
      .filter(([, amount]) => amount > 0n)
      .map(([unit, amount]) => formatAmount(unit, amount))
      .join(", ");
    const nextMilestone =
      phase === "cliff"
        ? `cliff in ${countdownText(schedule.cliffTime, now)}`
        : phase === "vesting"
          ? `fully vested in ${countdownText(schedule.endTime, now)}`
          : phase === "vested"
            ? `locker recovery opens in ${countdownText(schedule.recoveryTime, now)}`
            : "locker may recover the remainder";
    const card = document.createElement("div");
    card.className = "schedule";
    card.innerHTML = `
      <div class="row"><span class="phase">${phase}</span><span class="muted">${nextMilestone}</span></div>
      <div class="bar"><div style="width:${Math.round(vestedFraction(schedule, now) * 100)}%"></div></div>
      <div class="muted">Locked: ${schedule.assets.map((a) => formatAmount(assetUnit(a), a.total)).join(", ")}</div>
      <div class="muted">Claimable now: ${claimableText || "0"}</div>
      <div class="muted">Start ${new Date(schedule.startTime).toLocaleString()} · Cliff ${new Date(schedule.cliffTime).toLocaleString()} · End ${new Date(schedule.endTime).toLocaleString()} · Recovery ${new Date(schedule.recoveryTime).toLocaleString()}</div>
      <div class="mono muted">beneficiary ${schedule.beneficiary.hash.slice(0, 16)}… · locker ${schedule.locker.hash.slice(0, 16)}… · utxo ${position.utxo.input.txHash.slice(0, 16)}…#${position.utxo.input.outputIndex}</div>
    `;
    const actions = document.createElement("div");
    actions.className = "row";
    actions.style.marginTop = "10px";
    const claimBtn = document.createElement("button");
    claimBtn.textContent = "Claim";
    claimBtn.disabled =
      !wallet || schedule.beneficiary.hash !== myHash || !claimableText;
    claimBtn.onclick = () => run(() => claim(position));
    const cancelBtn = document.createElement("button");
    cancelBtn.textContent = "Cancel / recover";
    cancelBtn.disabled =
      !wallet || schedule.locker.hash !== myHash || now <= schedule.recoveryTime;
    cancelBtn.onclick = () => run(() => cancel(position));
    actions.append(claimBtn, cancelBtn);
    card.append(actions);
    container.append(card);
  }
}

async function refreshSchedules() {
  if (!provider || !scriptAddress) return;
  const utxos = await provider.fetchAddressUTxOs(scriptAddress);
  positions = [];
  for (const utxo of utxos) {
    if (!utxo.output.plutusData) continue;
    try {
      const schedule = decodeSchedule(utxo.output.plutusData);
      const amounts = {};
      for (const amount of utxo.output.amount) {
        amounts[amount.unit] = BigInt(amount.quantity);
      }
      positions.push({ utxo, schedule, amounts });
    } catch {
      // Not a KUNCI datum; ignore.
    }
  }
  renderSchedules();
}

async function run(action) {
  try {
    await action();
  } catch (error) {
    log(`Error: ${error.message || error}`);
  }
}

// --- wiring ---

function defaultTimes() {
  const now = Date.now();
  const set = (id, ms) => {
    const date = new Date(ms);
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    $(id).value = date.toISOString().slice(0, 16);
  };
  set("startTime", now);
  set("cliffTime", now + 7 * 86400_000);
  set("endTime", now + 30 * 86400_000);
  set("recoveryTime", now + 60 * 86400_000);
}

async function init() {
  $("networkBadge").textContent = `network: ${config.network}`;
  refreshProviderUi();
  defaultTimes();
  for (const id of ["projectId", "providerUrl"]) {
    $(id).addEventListener("change", async () => {
      localStorage.setItem(
        id === "projectId" ? "kunci.projectId" : "kunci.providerUrl",
        $(id).value.trim(),
      );
      provider = await makeProvider();
      refreshProviderUi();
      await run(refreshSchedules);
    });
  }
  try {
    await loadMesh();
    const wallets = mesh.BrowserWallet.getInstalledWallets();
    $("walletSelect").innerHTML = wallets
      .map((w) => `<option value="${w.name}">${w.name}</option>`)
      .join("");
    if (wallets.length === 0) log("No CIP-30 wallet found in this browser.");
    await loadBlueprint();
    provider = await makeProvider();
    await refreshSchedules();
  } catch (error) {
    log(`Init error: ${error.message || error}`);
  }
}

$("connectBtn").onclick = () =>
  run(async () => {
    await loadMesh();
    const name = $("walletSelect").value;
    if (!name) throw new Error("No wallet selected");
    wallet = await mesh.BrowserWallet.enable(name);
    walletAddress = await wallet.getChangeAddress();
    const networkId = await wallet.getNetworkId();
    log(`Connected ${name}: ${walletAddress} (networkId ${networkId})`);
    if (config.network !== "mainnet" && networkId !== 0) {
      log("Warning: wallet is on mainnet but the app targets a testnet.");
    }
    $("connectBtn").textContent = "Connected";
    $("lockBtn").disabled = false;
    if (!$("beneficiary").value) $("beneficiary").value = walletAddress;
    renderSchedules();
  });

$("lockBtn").onclick = () => run(lock);
$("refreshBtn").onclick = () => run(refreshSchedules);

init();
