/**
 * Watch Party Queue for a Special playlist request and write it where Cursor
 * on this PC can read it.
 *
 *   PARTYQUEUE_URL=http://10.10.1.30:8088 node scripts/occasion-cursor-watch.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const baseUrl = String(process.env.PARTYQUEUE_URL || "http://10.10.1.30:8088").replace(
  /\/$/,
  ""
);
const outFile =
  process.env.PARTYQUEUE_CURSOR_REQUEST_FILE ||
  path.join(root, "OCCASION-CURSOR-REQUEST.json");
const pollMs = Math.max(1000, Number(process.env.PARTYQUEUE_CURSOR_POLL_MS) || 3000);

let lastId = null;
try {
  const existing = JSON.parse(fs.readFileSync(outFile, "utf8"));
  if (existing?.id) lastId = existing.id;
} catch {
  /* first run */
}

async function tick() {
  const res = await fetch(`${baseUrl}/api/occasions/special/request`);
  if (!res.ok) throw new Error(`request poll failed: HTTP ${res.status}`);
  const flag = await res.json();
  if (flag?.status !== "pending" || !flag.id || flag.id === lastId) return;
  lastId = flag.id;
  fs.writeFileSync(outFile, JSON.stringify(flag, null, 2));
  const notes = flag.notes ? `\nNotes: ${flag.notes}` : "";
  console.log(
    `[occasion-cursor] ${flag.label || flag.occasionId} request ${flag.id}${notes}`
  );
}

console.log(`[occasion-cursor] watching ${baseUrl} -> ${outFile}`);
await tick().catch((err) => console.error("[occasion-cursor]", err.message));
setInterval(() => {
  void tick().catch((err) => console.error("[occasion-cursor]", err.message));
}, pollMs);
