// TrapWire by Spookyghost — native hub + API on Cloudflare Workers, backed by D1 (TRAPWIRE_DB).
// Read-only crowd defense: never asks for a wallet connection, never signs or sends transactions.
import {
  isSolanaAddress, getMintVerdict, getLatestScan, getWatchlistSummary, healthCounts, addCommunityReport, first, run,
  reserveDailyLiveScan, dailyLiveScans, reserveIpLiveScan, utcDay, utcHour, getFlagsIndex,
  RESCAN_COOLDOWN_SEC, PER_IP_HOURLY_LIMIT, DAILY_GLOBAL_CAP,
} from "./db";
import { type ScanResult } from "./scan";
import { scanMintAny } from "./router";
import { getOnchainProof } from "./proof";
import { HUB_HTML, HUB_CSS, HUB_JS, EXTENSION_ZIP_B64 } from "./assets";
import { PRIVACY_HTML } from "./privacy";

export interface TrapwireEnv {
  TRAPWIRE_DB: D1Database;
  SOLANA_RPC_URL?: string;
}

const RECENT_SCAN_MS = 5 * 60 * 1000;
const SCAN_TIMEOUT_MS = 55_000;
const RESCAN_COOLDOWN_MS = RESCAN_COOLDOWN_SEC * 1000; // 15-minute global per-mint rescan cooldown (D1 scans.created_at)
const REPORT_REASONS = ["Bundled Launch", "Dev Dumped", "Repeat Rugger", "Cloned Art/Ticker", "Cabal/Insider Ring"];

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
  "Access-Control-Max-Age": "86400",
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra },
  });
}

// ---- live scan with in-isolate in-flight dedupe ----
const inflight = new Map<string, Promise<ScanResult>>();
function scanMint(env: TrapwireEnv, mint: string, trigger: string): Promise<ScanResult> {
  const ex = inflight.get(mint);
  if (ex) return ex;
  const p = scanMintAny(env.TRAPWIRE_DB, env.SOLANA_RPC_URL!, mint, trigger, SCAN_TIMEOUT_MS).finally(() => inflight.delete(mint));
  inflight.set(mint, p);
  return p;
}
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("scan timed out")), ms);
    p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
  });
}

// ---- tiny per-isolate per-IP rate limits ----
const buckets = new Map<string, number[]>();
function rateOk(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { buckets.set(key, arr); return false; }
  arr.push(now); buckets.set(key, arr);
  if (buckets.size > 5000) buckets.clear();
  return true;
}
const ipOf = (req: Request) => (req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "?").split(",")[0].trim();

// ---- RPC credit guardrails ----
/** SHA-256 hex prefix of the client IP, so raw IPs are never stored in D1. */
async function ipHashOf(req: Request): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("trapwire-ip:" + ipOf(req)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
function fmtDur(sec: number): string {
  const m = Math.floor(sec / 60), s = sec % 60;
  return m > 0 ? m + "m " + s + "s" : s + "s";
}
function secsToNextUtcHour(now = Date.now()) { return Math.max(1, Math.ceil((3600_000 - (now % 3600_000)) / 1000)); }
function secsToNextUtcDay(now = Date.now()) { return Math.max(1, Math.ceil((86400_000 - (now % 86400_000)) / 1000)); }

type Reservation = { ok: true } | { ok: false; kind: "rate_limited" | "daily_cap_reached"; dailyLiveScans?: number };
/** Reserve one live RPC scan: per-IP hourly limit first, then the global daily cap. Only called when a live RPC scan will actually run. */
async function reserveLiveScan(db: D1Database, req: Request, opts: { perIp: boolean }): Promise<Reservation> {
  const now = Date.now();
  const day = utcDay(now);
  let ipHash: string | null = null;
  const hour = utcHour(now);
  if (opts.perIp) {
    ipHash = await ipHashOf(req);
    if (!(await reserveIpLiveScan(db, ipHash, hour))) return { ok: false, kind: "rate_limited" };
  }
  if (!(await reserveDailyLiveScan(db, day))) {
    // No live scan will run, so give the per-IP slot back.
    if (ipHash) await run(db, "UPDATE rpc_ip_usage SET count = count - 1 WHERE ip_hash=? AND hour_bucket=? AND count > 0", ipHash, hour);
    return { ok: false, kind: "daily_cap_reached", dailyLiveScans: await dailyLiveScans(db, day) };
  }
  return { ok: true };
}

async function hasBeenScanned(db: D1Database, mint: string): Promise<boolean> {
  if (await getLatestScan(db, mint)) return true;
  return !!(await first(db, "SELECT id FROM alerts WHERE mint=? LIMIT 1", mint));
}

async function handleCheck(req: Request, env: TrapwireEnv, mint: string, url: URL): Promise<Response> {
  if (!isSolanaAddress(mint)) return json(400, { error: "invalid mint: expected a Solana base58 address" });
  const db = env.TRAPWIRE_DB;
  const wantScan = url.searchParams.get("scan") === "1";
  let liveScan: any = null;
  let extra: Record<string, unknown> = {};
  if (wantScan) {
    // Guardrail 1: 15-minute global per-mint rescan cooldown. A mint scanned < 900s ago is served from D1 with 0 RPC,
    // even when the client passes force=1.
    const last = await getLatestScan(db, mint);
    const ageMs = last ? Date.now() - Number(last.created_at) : Infinity;
    if (!env.SOLANA_RPC_URL) {
      liveScan = { ran: false, reason: "live on-chain scan unavailable: RPC not configured" };
    } else if (ageMs < RESCAN_COOLDOWN_MS) {
      const remaining = Math.max(1, Math.ceil((RESCAN_COOLDOWN_MS - ageMs) / 1000));
      const note = "Served from cache (next live rescan available in " + fmtDur(remaining) + ")";
      extra = { cached: true, rescanCooldownSec: remaining, note };
      liveScan = { ran: false, cooldown: true, cached: true, rescanCooldownSec: remaining, reason: note, lastScanAt: last?.created_at ?? null };
    } else if (inflight.has(mint)) {
      // Same mint is already being scanned live on this isolate: join it instead of spending another budget slot.
      const t0 = Date.now();
      try {
        const r = await withTimeout(scanMint(env, mint, "api"), SCAN_TIMEOUT_MS + 5_000);
        liveScan = { ran: true, rescanned: !!last, joinedInflight: true, latencyMs: Date.now() - t0, trapScore: r.trapScore, alert: r.alert, partial: r.throttled.length > 0 };
      } catch (e: any) {
        liveScan = scanFailure(e);
      }
    } else {
      // Guardrails 2 + 3: per-IP 5 live scans/hour and global 700 live scans/UTC day, both counted atomically in D1.
      const res = await reserveLiveScan(db, req, { perIp: true });
      if (!res.ok) {
        const verdict: any = await getMintVerdict(db, mint);
        verdict.proof = await proofFor(db, verdict);
        if (res.kind === "rate_limited") {
          const retryAfterSec = secsToNextUtcHour();
          return json(429, { error: "rate_limited", message: "Free live-scan limit reached (5/hour). Cached lookups remain unlimited.", retryAfterSec, verdict }, { "Retry-After": String(retryAfterSec) });
        }
        const retryAfterSec = secsToNextUtcDay();
        return json(429, { error: "daily_cap_reached", message: "Daily live-scan budget (700/day) reached. Cached verdicts and the watchlist remain live and free.",
          dailyLiveScans: res.dailyLiveScans ?? DAILY_GLOBAL_CAP, dailyLiveScanCap: DAILY_GLOBAL_CAP, retryAfterSec, verdict }, { "Retry-After": String(retryAfterSec) });
      }
      const t0 = Date.now();
      try {
        const r = await withTimeout(scanMint(env, mint, "api"), SCAN_TIMEOUT_MS + 5_000);
        liveScan = { ran: true, rescanned: !!last, joinedInflight: false, latencyMs: Date.now() - t0, trapScore: r.trapScore, alert: r.alert, partial: r.throttled.length > 0 };
      } catch (e: any) {
        liveScan = scanFailure(e);
      }
    }
  }
  const v: any = await getMintVerdict(db, mint);
  v.proof = await proofFor(db, v);
  if (liveScan) v.liveScan = liveScan;
  Object.assign(v, extra);
  return json(200, v);
}

/** Attach on-chain proof receipts (0 RPC). Never lets a proof lookup failure break the verdict. */
async function proofFor(db: D1Database, v: any) {
  try { return await getOnchainProof(db, v); } catch (e: any) { console.error("[trapwire proof]", String(e?.message || e).slice(0, 200)); return null; }
}

function scanFailure(e: any) {
  const msg = String(e?.message || e);
  let reason = msg.slice(0, 200);
  if (/not a Solana token mint/.test(msg)) reason = msg;
  else if (/not a pump.fun launch/.test(msg)) reason = "not a pump.fun launch";
  else if (/no signatures for mint/.test(msg)) reason = "no on-chain transactions found for this mint";
  else if (/creation tx unavailable/.test(msg)) reason = "could not find this mint's creation transaction on-chain";
  return { ran: false, error: reason, unsupported: /not a Solana token mint|not a pump.fun launch|no signatures for mint/.test(msg) || undefined };
}

async function readJsonBody(req: Request, max = 16 * 1024): Promise<any> {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > max) throw new Error("body too large");
  const txt = await req.text();
  if (txt.length > max) throw new Error("body too large");
  return JSON.parse(txt);
}

async function handleReport(req: Request, env: TrapwireEnv): Promise<Response> {
  const db = env.TRAPWIRE_DB;
  if (!rateOk("report:" + ipOf(req), 10, 10 * 60_000)) return json(429, { error: "too many reports, try again later" });
  let body: any;
  try { body = await readJsonBody(req); } catch { return json(400, { error: "invalid JSON body" }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json(400, { error: "invalid JSON body" });
  const mint = typeof body.mint === "string" ? body.mint.trim() : "";
  if (!isSolanaAddress(mint)) return json(400, { error: "invalid mint: expected a Solana base58 address" });
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!REPORT_REASONS.includes(reason)) return json(400, { error: "invalid reason", allowed: REPORT_REASONS });
  if (body.note != null && String(body.note).length > 500) return json(400, { error: "note too long (max 500)" });
  const note = body.note == null ? null : String(body.note).trim().slice(0, 500) || null;
  const evidenceUrl: string | null = body.evidenceUrl == null ? null : String(body.evidenceUrl).trim() || null;
  if (evidenceUrl) {
    if (evidenceUrl.length > 300) return json(400, { error: "evidenceUrl too long (max 300)" });
    try { const u = new URL(evidenceUrl); if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(); } catch { return json(400, { error: "evidenceUrl must be an http(s) URL" }); }
  }

  let verified = false;
  let verification = "unverified: on-chain RPC not configured";
  let trapScore: number | null = null;
  let flags: any[] = [];
  const before = await getMintVerdict(db, mint);
  if (env.SOLANA_RPC_URL) {
    try {
      const scanned = await hasBeenScanned(db, mint);
      const last = await getLatestScan(db, mint);
      const recent = last && Date.now() - last.created_at < RECENT_SCAN_MS;
      // Reports share the global daily live-scan budget, so they can't be used to bypass the RPC cap.
      const needsRpc = !scanned;
      const budget = needsRpc ? await reserveLiveScan(db, req, { perIp: false }) : ({ ok: true } as Reservation);
      if (!budget.ok) throw new Error("daily live-scan budget reached, on-chain verification skipped");
      if (!scanned && !recent && rateOk("scan:" + ipOf(req), 12, 60_000)) {
        await withTimeout(scanMint(env, mint, "report"), SCAN_TIMEOUT_MS + 5_000);
      } else if (!scanned) {
        // Lightweight on-chain check: confirm the mint exists on Solana.
        const r = await fetch(env.SOLANA_RPC_URL, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }] }),
          signal: AbortSignal.timeout(8000) });
        const j: any = await r.json();
        if (!j?.result?.value) throw new Error("mint not found on-chain");
      }
      const v = await getMintVerdict(db, mint);
      trapScore = v.trapScore; flags = v.flags;
      verified = v.status === "TRAP";
      verification = verified ? "verified on-chain: TrapWire trap signals found" : v.scanned ? "unverified: on-chain scan found no trap signal" : "unverified: mint exists on-chain but has not been deep-scanned";
    } catch (e: any) {
      trapScore = before.trapScore; flags = before.flags;
      verified = before.status === "TRAP";
      verification = verified ? "verified from existing TrapWire records" : "unverified: on-chain check failed (" + String(e?.message || e).slice(0, 120) + ")";
    }
  } else {
    trapScore = before.trapScore; flags = before.flags;
    if (before.status === "TRAP") { verified = true; verification = "verified from existing TrapWire records"; }
  }
  const report = await addCommunityReport(db, { mint, reason, note, evidenceUrl, verified, trapScore, flags });
  return json(201, { ok: true, report, verification, verdict: await verdictWithProof(db, mint) });
}

async function verdictWithProof(db: D1Database, mint: string) { const v: any = await getMintVerdict(db, mint); v.proof = await proofFor(db, v); return v; }

let zipBytes: Uint8Array | null = null;
function extensionZip(): Uint8Array {
  if (!zipBytes) {
    const bin = atob(EXTENSION_ZIP_B64);
    zipBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) zipBytes[i] = bin.charCodeAt(i);
  }
  return zipBytes;
}

function asset(body: BodyInit | null, type: string, extra: Record<string, string> = {}): Response {
  return new Response(body, { status: 200, headers: { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=300", ...extra } });
}

// ---- cached flags index (0 RPC) with a 30s per-isolate cache ----
let flagsCache: { at: number; limit: number; body: string } | null = null;
async function handleFlags(env: TrapwireEnv, url: URL, head: boolean): Promise<Response> {
  const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") || 1000) || 1000));
  const now = Date.now();
  if (!flagsCache || flagsCache.limit !== limit || now - flagsCache.at > 30_000) {
    flagsCache = { at: now, limit, body: JSON.stringify(await getFlagsIndex(env.TRAPWIRE_DB, limit)) };
  }
  return new Response(head ? null : flagsCache.body, {
    status: 200,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=30", "X-Content-Type-Options": "nosniff" },
  });
}

/** Handles every request whose path is /trapwire or starts with /trapwire/. */
export async function handleTrapwire(request: Request, env: TrapwireEnv, url: URL): Promise<Response> {
  const method = request.method;
  try {
    if (url.pathname === "/trapwire") {
      return new Response(null, { status: 301, headers: { Location: "/trapwire/" + url.search, "Cache-Control": "public, max-age=300" } });
    }
    const sub = url.pathname.slice("/trapwire".length) || "/";
    const isApi = sub === "/api" || sub.startsWith("/api/");

    if (method === "OPTIONS" && (isApi || sub === "/health")) return new Response(null, { status: 204, headers: CORS });

    if (isApi) {
      if (sub === "/api/flags" || sub === "/api/flags/") {
        if (method !== "GET" && method !== "HEAD") return json(405, { error: "GET only" }, { Allow: "GET, HEAD, OPTIONS" });
        return await handleFlags(env, url, method === "HEAD");
      }
      if (sub === "/api/watchlist") {
        if (method !== "GET" && method !== "HEAD") return json(405, { error: "GET only" });
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 25) || 25));
        return json(200, await getWatchlistSummary(env.TRAPWIRE_DB, limit));
      }
      const m = sub.match(/^\/api\/check\/([^/]+)\/?$/);
      if (m) {
        if (method !== "GET" && method !== "HEAD") return json(405, { error: "GET only" });
        let mint = m[1];
        try { mint = decodeURIComponent(mint); } catch { /* keep raw */ }
        return await handleCheck(request, env, mint.trim(), url);
      }
      if (sub === "/api/report" || sub === "/api/report/") {
        if (method !== "POST") return json(405, { error: "POST only" }, { Allow: "POST, OPTIONS" });
        return await handleReport(request, env);
      }
      return json(404, { error: "unknown endpoint" });
    }

    if (sub === "/health" || sub === "/health/") {
      if (method !== "GET" && method !== "HEAD") return json(405, { error: "GET only" });
      const counts = await healthCounts(env.TRAPWIRE_DB);
      const dailyLiveScansToday = await dailyLiveScans(env.TRAPWIRE_DB, utcDay());
      return json(200, { ok: true, service: "trapwire", name: "TrapWire by Spookyghost", storage: "cloudflare-d1", counts, rpcConfigured: !!env.SOLANA_RPC_URL,
        rpcGuardrails: { rescanCooldownSec: RESCAN_COOLDOWN_SEC, perIpHourlyLimit: PER_IP_HOURLY_LIMIT, dailyGlobalCap: DAILY_GLOBAL_CAP, dailyLiveScansToday }, time: Date.now() });
    }

    if (method !== "GET" && method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    const head = method === "HEAD";
    if (sub === "/" || sub === "/index.html") return asset(head ? null : HUB_HTML, "text/html; charset=utf-8");
    if (sub === "/styles.css") return asset(head ? null : HUB_CSS, "text/css; charset=utf-8");
    if (sub === "/app.js") return asset(head ? null : HUB_JS, "text/javascript; charset=utf-8");
    if (sub === "/privacy" || sub === "/privacy/") return asset(head ? null : PRIVACY_HTML, "text/html; charset=utf-8");
    if (sub === "/trapwire-extension.zip") {
      const z = extensionZip();
      return asset(head ? null : z, "application/zip", { "Content-Disposition": 'attachment; filename="trapwire-extension.zip"', "Content-Length": String(z.byteLength) });
    }
    return new Response(head ? null : "not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  } catch (e: any) {
    console.error("[trapwire error]", String(e?.message || e).slice(0, 300));
    return json(500, { error: "internal error" });
  }
}
