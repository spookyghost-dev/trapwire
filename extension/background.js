// TrapWire by Spookyghost — service worker. Proxies API calls so content scripts on https pages
// can reach the TrapWire API without mixed-content or CORS issues. Read-only GETs only.
const DEFAULT_API = "https://spookyghost.dev/trapwire";
const FLAGS_TTL_MS = 60_000;
let flagsMem = null; // { at, apiBase, data }
let flagsInflight = null;

async function getBase() {
  const { apiBase } = await chrome.storage.local.get({ apiBase: DEFAULT_API });
  return String(apiBase || DEFAULT_API).replace(/\/+$/, "");
}

// Cached flags index (0 RPC on the server). Memory cache -> chrome.storage.local -> network, refreshed every 60s.
async function getFlags(force) {
  const base = await getBase();
  const now = Date.now();
  if (!force && flagsMem && flagsMem.apiBase === base && now - flagsMem.at < FLAGS_TTL_MS) return { ok: true, data: flagsMem.data, apiBase: base, cached: true };
  if (!force && !flagsMem) {
    const { flagsCache } = await chrome.storage.local.get({ flagsCache: null });
    if (flagsCache && flagsCache.apiBase === base && now - flagsCache.at < FLAGS_TTL_MS && flagsCache.data) {
      flagsMem = flagsCache;
      return { ok: true, data: flagsMem.data, apiBase: base, cached: true };
    }
  }
  if (flagsInflight) return flagsInflight;
  flagsInflight = (async () => {
    try {
      const r = await fetch(base + "/api/flags", { cache: "no-store" });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body || typeof body.mints !== "object") throw new Error("flags HTTP " + r.status);
      flagsMem = { at: Date.now(), apiBase: base, data: { updatedAt: body.updatedAt, count: body.count, mints: body.mints } };
      await chrome.storage.local.set({ flagsCache: flagsMem });
      return { ok: true, data: flagsMem.data, apiBase: base, cached: false };
    } catch (e) {
      // Fall back to the last good copy (even if stale) so badges keep working offline.
      const { flagsCache } = await chrome.storage.local.get({ flagsCache: null });
      if (flagsCache && flagsCache.data) return { ok: true, data: flagsCache.data, apiBase: base, cached: true, stale: true };
      return { ok: false, error: String((e && e.message) || e), apiBase: base };
    } finally {
      flagsInflight = null;
    }
  })();
  return flagsInflight;
}

async function check(msg) {
  try {
    const base = await getBase();
    const q = msg.scan ? "?scan=1" + (msg.force ? "&force=1" : "") : "";
    const r = await fetch(base + "/api/check/" + encodeURIComponent(msg.mint) + q, { cache: "no-store" });
    const body = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, body, apiBase: base };
  } catch (e) {
    return { ok: false, status: 0, error: String((e && e.message) || e) };
  }
}


// ---- v0.2.1: DexScreener pair address -> base token mint (free public DexScreener API, 0 RPC credits) ----
// DexScreener screener rows link to /solana/<pairAddress>, so the mint has to be looked up.
const PAIR_TTL_MS = 15 * 60_000;
const PAIR_FAIL_TTL_MS = 60_000;
const PAIR_B58 = /^[1-9A-HJ-NP-Za-km-zLl]{32,44}$/; // DexScreener lowercases hrefs, turning "L" into "l"
const pairToMint = new Map(); // lowercased pair -> { mint: string|null, ts, ttl }
let dexApiCalls = 0; // diagnostics for tests

function pairFromList(j, want) {
  const list = [];
  if (j && Array.isArray(j.pairs)) list.push(...j.pairs);
  else if (j && Array.isArray(j)) list.push(...j);
  if (j && j.pair && typeof j.pair === "object") list.push(j.pair);
  for (const p of list) {
    if (p && typeof p.pairAddress === "string" && p.pairAddress.toLowerCase() === want && p.baseToken && typeof p.baseToken.address === "string") return p.baseToken.address;
  }
  return null;
}

async function resolveDexPairs(pairs) {
  const map = {};
  const now = Date.now();
  const need = [];
  const seen = new Set();
  for (const raw of Array.isArray(pairs) ? pairs.slice(0, 300) : []) {
    const p = String(raw || "").trim();
    if (!PAIR_B58.test(p)) continue;
    const key = p.toLowerCase();
    const hit = pairToMint.get(key);
    if (hit && now - hit.ts < hit.ttl) { if (hit.ttl === PAIR_TTL_MS) map[p] = hit.mint; continue; } // recent failures: stay unresolved, no refetch for 60s
    if (!seen.has(key)) { seen.add(key); need.push(p); }
  }
  for (let i = 0; i < need.length; i += 30) {
    const batch = need.slice(i, i + 30);
    let j = null, ok = false;
    try {
      dexApiCalls++;
      const r = await fetch("https://api.dexscreener.com/latest/dex/pairs/solana/" + batch.map(encodeURIComponent).join(","), { cache: "no-store" });
      if (r.ok) { j = await r.json().catch(() => null); ok = !!j; }
    } catch (_e) { ok = false; }
    const t = Date.now();
    for (const p of batch) {
      const key = p.toLowerCase();
      if (ok) {
        const mint = pairFromList(j, key); // preserve exact base58 mint casing
        pairToMint.set(key, { mint, ts: t, ttl: PAIR_TTL_MS });
        map[p] = mint;
      } else {
        // Network/API failure: short negative cache, report as unresolved (undefined) so the page retries later.
        pairToMint.set(key, { mint: null, ts: t, ttl: PAIR_FAIL_TTL_MS });
      }
    }
  }
  // Fill duplicates that were skipped above from the cache.
  for (const raw of Array.isArray(pairs) ? pairs : []) {
    const p = String(raw || "").trim();
    if (!(p in map)) { const hit = pairToMint.get(p.toLowerCase()); if (hit && hit.mint) map[p] = hit.mint; else if (hit && hit.ttl === PAIR_TTL_MS) map[p] = null; }
  }
  if (pairToMint.size > 5000) { const cut = Date.now() - PAIR_TTL_MS; for (const [k, v] of pairToMint) if (v.ts < cut) pairToMint.delete(k); }
  return { ok: true, map };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === "trapwire:check") { check(msg).then(sendResponse); return true; }
  if (msg.type === "trapwire:flags") { getFlags(!!msg.force).then(sendResponse); return true; }
  if (msg.type === "TRAPWIRE_RESOLVE_DEX_PAIRS") { resolveDexPairs(msg.pairs).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e), map: {} })); return true; }
});

// Best-effort periodic refresh while the worker is alive (content scripts also poll every 60s).
try {
  chrome.alarms && chrome.alarms.create("trapwire-flags", { periodInMinutes: 1 });
  chrome.alarms && chrome.alarms.onAlarm.addListener((a) => { if (a.name === "trapwire-flags") getFlags(true); });
} catch (_e) { /* alarms permission not granted: polling from content scripts is enough */ }
getFlags(false);
