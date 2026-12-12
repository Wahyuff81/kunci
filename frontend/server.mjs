// KUNCI frontend server — zero dependencies, Node >= 22.
//
//   just frontend            (from the repo root, or `just -f frontend/Justfile dev`)
//
// Serves the static dashboard in public/, plus three dynamic routes:
//   /config.js       runtime config from the environment (see .env.example)
//   /blueprint.json  ../blueprint/plutus.json, the on-chain -> off-chain
//                    contract (404 with a hint until `just build-on-chain`)
//   /logo.png        ../assets/logo.png
//
// Configuration comes from frontend/.env (copy .env.example) or the process
// environment; the shared ../.env seam is read too, so a local devnet's
// INDEXER_URL is picked up automatically. Provider keys are the user's own
// and are only ever sent to their own browser.

import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "public");
const rootDir = resolve(here, "..");

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
}
loadEnvFile(join(here, ".env"));
loadEnvFile(join(rootDir, ".env"));

const config = {
  network: process.env.NETWORK || "preprod",
  blockfrostProjectId: process.env.BLOCKFROST_PROJECT_ID || "",
  providerUrl: process.env.PROVIDER_URL || "",
  indexerUrl: (process.env.INDEXER_URL || "").trim(),
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function send(res, status, body, type) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = decodeURIComponent(url.pathname);

  if (path === "/config.js") {
    return send(
      res,
      200,
      `window.KUNCI_CONFIG = ${JSON.stringify(config)};\n`,
      MIME[".js"],
    );
  }
  if (path === "/blueprint.json") {
    const blueprintPath = join(rootDir, "blueprint", "plutus.json");
    if (!existsSync(blueprintPath)) {
      return send(
        res,
        404,
        JSON.stringify({
          error: "blueprint/plutus.json not found — run `just build-on-chain` first",
        }),
        MIME[".json"],
      );
    }
    return send(res, 200, readFileSync(blueprintPath), MIME[".json"]);
  }
  if (path === "/logo.png") {
    const logoPath = join(rootDir, "assets", "logo.png");
    if (existsSync(logoPath)) return send(res, 200, readFileSync(logoPath), MIME[".png"]);
  }

  const filePath = normalize(join(publicDir, path === "/" ? "index.html" : path));
  if (!filePath.startsWith(publicDir) || !existsSync(filePath)) {
    return send(res, 404, "not found", "text/plain");
  }
  return send(res, 200, readFileSync(filePath), MIME[extname(filePath)] || "text/plain");
});

const port = Number(process.env.PORT || 3000);
server.listen(port, () => {
  console.log(`KUNCI frontend: http://localhost:${port}  (network: ${config.network})`);
  if (!config.blockfrostProjectId && !config.providerUrl && !config.indexerUrl) {
    console.log(
      "No provider key configured — the dashboard falls back to the public Koios API on preprod/preview; set BLOCKFROST_PROJECT_ID or PROVIDER_URL in frontend/.env (see .env.example) to override.",
    );
  }
});
