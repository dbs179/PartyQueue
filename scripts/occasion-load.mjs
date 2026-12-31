#!/usr/bin/env node
// Hand an occasion pack to a running Party Queue on the LAN.
// Dry-run first, then load. Mix is left alone. Guest requests pause when the
// pack says guestLock.
//
//   PARTYQUEUE_URL=http://192.168.1.50:8080 \
//   PARTYQUEUE_HOST_PIN=1234 \
//   node scripts/occasion-load.mjs nye --dry-run
//
//   node scripts/occasion-load.mjs nye

const base = String(process.env.PARTYQUEUE_URL || "http://127.0.0.1:8080").replace(
  /\/$/,
  ""
);
const pin = String(process.env.PARTYQUEUE_HOST_PIN || "").trim();
const packId = String(process.argv[2] || "").trim();
const dryRun = process.argv.includes("--dry-run");
const refresh = process.argv.includes("--refresh");

if (!packId) {
  console.error("Usage: node scripts/occasion-load.mjs <pack-id> [--dry-run] [--refresh]");
  process.exit(1);
}

async function hostHeaders() {
  const headers = {
    "Content-Type": "application/json",
    Origin: base,
  };
  if (!pin) return headers;
  const res = await fetch(`${base}/api/settings/verify-pin`, {
    method: "POST",
    headers,
    body: JSON.stringify({ pin }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || "Host PIN was rejected.");
  }
  const cookie = res.headers.get("set-cookie");
  if (cookie) headers.Cookie = cookie.split(";")[0];
  return headers;
}

const headers = await hostHeaders();
const res = await fetch(`${base}/api/occasions/${encodeURIComponent(packId)}/load`, {
  method: "POST",
  headers,
  body: JSON.stringify({ dryRun, refreshPlaylists: refresh }),
});
const data = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(data.error || `Load failed (${res.status})`);
  process.exit(1);
}
console.log(JSON.stringify(data, null, 2));
