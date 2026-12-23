// TrapWire by Spookyghost — D1 storage + Dirty Dev / Funder watchlist (ported from the Node SQLite version).
import { DEV_FUNDERS } from "./assets";

export const IGNORE_WALLETS: Record<string, string> = {
  "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9": "Binance (hot 2)",
  "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM": "Binance (3)",
  "5g7yNHyGLJ7fiQ9SN9mf47opDnMjc585kqXWt6d7aBWs": "Coinbase (hot)",
  "C68a6RCGLiPskbPYtAcsCjhG8tfTWYcoB4JjCrXFdqyo": "OKX (hot)",
  "6LY1JzAFVZsP2a2xKrtU6znQMQ5h4i7tocWdgrkZzkzF": "Kraken (hot)",
  "u6PJ8DtQuPFnfmwHbGFULQ4u4EgjDiyYKjVEsynXq2w": "Gate (hot)",
  "11111111111111111111111111111111": "System Program",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA": "SPL Token Program",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb": "Token-2022 Program",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL": "Associated Token Program",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "pump.fun program",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA": "PumpSwap AMM program",
  "ComputeBudget111111111111111111111111111111": "Compute Budget",
  "SysvarRent111111111111111111111111111111111": "Sysvar Rent",
  "Vote111111111111111111111111111111111111111": "Vote Program",
  "Stake11111111111111111111111111111111111111": "Stake Program",
};

export function isIgnored(w: string | null | undefined): boolean {
  return !!w && Object.prototype.hasOwnProperty.call(IGNORE_WALLETS, w);
}

export function normalize(s: string | null | undefined): string {
  return (s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
}

type Row = Record<string, any>;

export async function all<T = Row>(db: D1Database, sql: string, ...args: unknown[]): Promise<T[]> {
  const r = await db.prepare(sql).bind(...args).all<T>();
  return r.results ?? [];
}
export async function first<T = Row>(db: D1Database, sql: string, ...args: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...args).first<T>()) ?? null;
}
export async function run(db: D1Database, sql: string, ...args: unknown[]): Promise<D1Result> {
  return db.prepare(sql).bind(...args).run();
}

export interface LaunchRow {
  mint: string; name: string | null; symbol: string | null; uri: string | null;
  image_url: string | null; image_hash: string | null; dev_wallet: string | null;
  initial_buy_sol: number | null; mcap_sol: number | null; slot: number | null;
  created_at: number | null; create_sig: string | null; pool: string | null;
  norm_symbol: string | null; norm_name: string | null; max_mcap_sol: number | null;
  migrated: number; scanned: number; clone_of: string | null;
}

const LAUNCH_COLS = new Set(["name", "symbol", "uri", "image_url", "image_hash", "dev_wallet", "initial_buy_sol", "mcap_sol", "slot", "created_at", "create_sig", "pool", "norm_symbol", "norm_name", "max_mcap_sol", "migrated", "scanned", "clone_of"]);

export async function insertLaunch(db: D1Database, l: Partial<LaunchRow> & { mint: string }): Promise<boolean> {
  const r = await run(db, `INSERT OR IGNORE INTO launches
    (mint,name,symbol,uri,dev_wallet,initial_buy_sol,mcap_sol,max_mcap_sol,slot,created_at,create_sig,pool,norm_symbol,norm_name)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    l.mint, l.name ?? null, l.symbol ?? null, l.uri ?? null, l.dev_wallet ?? null,
    l.initial_buy_sol ?? null, l.mcap_sol ?? null, l.mcap_sol ?? null, l.slot ?? null,
    l.created_at ?? Date.now(), l.create_sig ?? null, l.pool ?? null,
    normalize(l.symbol), normalize(l.name));
  return Number(r.meta?.changes ?? 0) > 0;
}

export function getLaunch(db: D1Database, mint: string): Promise<LaunchRow | null> {
  return first<LaunchRow>(db, "SELECT * FROM launches WHERE mint=?", mint);
}

export async function updateLaunch(db: D1Database, mint: string, fields: Record<string, unknown>) {
  const keys = Object.keys(fields).filter((k) => LAUNCH_COLS.has(k));
  if (!keys.length) return;
  await run(db, "UPDATE launches SET " + keys.map((k) => k + "=?").join(",") + " WHERE mint=?", ...keys.map((k) => fields[k] ?? null), mint);
}

export async function upsertLaunchStub(db: D1Database, mint: string, fields: Partial<LaunchRow>) {
  if (!(await getLaunch(db, mint))) await insertLaunch(db, { mint, ...fields });
  else await updateLaunch(db, mint, fields as Record<string, unknown>);
}

export async function findClones(db: D1Database, mint: string, opts: { symbol?: string | null; name?: string | null; imageHash?: string | null; imageUrl?: string | null; windowMs?: number }) {
  const since = Date.now() - (opts.windowMs ?? 7 * 24 * 3600 * 1000);
  const ns = normalize(opts.symbol), nn = normalize(opts.name);
  const out: any[] = [];
  const seen = new Set<string>();
  const push = (rows: any[], match: string) => {
    for (const r of rows) {
      if (r.mint === mint) continue;
      if (seen.has(r.mint)) { const e = out.find((o) => o.mint === r.mint)!; if (!e.match.includes(match)) e.match += "+" + match; continue; }
      seen.add(r.mint);
      out.push({ ...r, match });
    }
  };
  const cols = "mint,symbol,name,dev_wallet,created_at,max_mcap_sol,migrated";
  if (opts.imageHash) push(await all(db, "SELECT " + cols + " FROM launches WHERE image_hash=? AND mint<>? ORDER BY created_at DESC LIMIT 10", opts.imageHash, mint), "image");
  if (opts.imageUrl) push(await all(db, "SELECT " + cols + " FROM launches WHERE image_url=? AND mint<>? ORDER BY created_at DESC LIMIT 10", opts.imageUrl, mint), "image_url");
  if (ns.length >= 2) push(await all(db, "SELECT " + cols + " FROM launches WHERE norm_symbol=? AND mint<>? AND created_at>=? ORDER BY created_at DESC LIMIT 25", ns, mint, since), "ticker");
  if (nn.length >= 3) push(await all(db, "SELECT " + cols + " FROM launches WHERE norm_name=? AND mint<>? AND created_at>=? ORDER BY created_at DESC LIMIT 25", nn, mint, since), "name");
  return out;
}

export const getFlaggedDev = (db: D1Database, wallet: string) => first(db, "SELECT * FROM flagged_devs WHERE wallet=?", wallet);
export const getFlaggedFunder = (db: D1Database, wallet: string) => first(db, "SELECT * FROM flagged_funders WHERE wallet=?", wallet);

export async function flagDev(db: D1Database, wallet: string, mint: string, symbol: string | null, reasons: string[]) {
  const now = Date.now();
  const ex = await getFlaggedDev(db, wallet);
  if (!ex) {
    await run(db, "INSERT INTO flagged_devs (wallet,offense_count,reasons_json,last_mint,last_symbol,first_seen,last_seen,offense_mints_json) VALUES (?,?,?,?,?,?,?,?)",
      wallet, 1, JSON.stringify(reasons), mint, symbol, now, now, JSON.stringify([mint]));
    return;
  }
  const mints: string[] = pj(ex.offense_mints_json, []);
  const prev: string[] = pj(ex.reasons_json, []);
  const merged = [...new Set([...prev, ...reasons])];
  if (!mints.includes(mint)) mints.push(mint);
  await run(db, "UPDATE flagged_devs SET offense_count=?, reasons_json=?, last_mint=?, last_symbol=?, last_seen=?, offense_mints_json=? WHERE wallet=?",
    mints.length, JSON.stringify(merged), mint, symbol, now, JSON.stringify(mints), wallet);
}

export async function flagFunder(db: D1Database, wallet: string, dev: string | null, mint: string) {
  if (isIgnored(wallet)) return;
  const now = Date.now();
  const ex = await getFlaggedFunder(db, wallet);
  if (!ex) {
    await run(db, "INSERT INTO flagged_funders (wallet,offense_count,linked_devs_json,last_mint,first_seen,last_seen,offense_mints_json) VALUES (?,?,?,?,?,?,?)",
      wallet, 1, JSON.stringify(dev ? [dev] : []), mint, now, now, JSON.stringify([mint]));
    return;
  }
  const devs: string[] = pj(ex.linked_devs_json, []);
  const mints: string[] = pj(ex.offense_mints_json, []);
  if (dev && !devs.includes(dev)) devs.push(dev);
  if (!mints.includes(mint)) mints.push(mint);
  await run(db, "UPDATE flagged_funders SET offense_count=?, linked_devs_json=?, last_mint=?, last_seen=?, offense_mints_json=? WHERE wallet=?",
    mints.length, JSON.stringify(devs), mint, now, JSON.stringify(mints), wallet);
}

export const priorLaunchesByDev = (db: D1Database, dev: string, excludeMint: string) =>
  all(db, "SELECT mint,symbol,name,created_at,max_mcap_sol,migrated FROM launches WHERE dev_wallet=? AND mint<>? ORDER BY created_at DESC LIMIT 50", dev, excludeMint);

export async function insertAlert(db: D1Database, a: { mint: string; symbol: string | null; name: string | null; trigger_type: string; trap_score: number; flags: unknown; formatted: string }) {
  await run(db, "INSERT INTO alerts (mint,symbol,name,trigger_type,trap_score,flags_json,formatted_alert,created_at) VALUES (?,?,?,?,?,?,?,?)",
    a.mint, a.symbol, a.name, a.trigger_type, a.trap_score, JSON.stringify(a.flags), a.formatted, Date.now());
}

export async function insertScan(db: D1Database, s: { mint: string; trigger_type: string; latency_ms: number; rpc_calls: unknown; cu: number; throttled: unknown; trap_score: number; alerted: boolean; result: unknown }) {
  await run(db, "INSERT INTO scans (mint,trigger_type,latency_ms,rpc_calls_json,cu_estimate,throttled_json,trap_score,alerted,result_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    s.mint, s.trigger_type, s.latency_ms, JSON.stringify(s.rpc_calls), s.cu, JSON.stringify(s.throttled), s.trap_score, s.alerted ? 1 : 0, JSON.stringify(s.result), Date.now());
}

export async function counts(db: D1Database) {
  const r = await first<Row>(db, `SELECT
    (SELECT COUNT(*) FROM launches) AS launches,
    (SELECT COUNT(*) FROM flagged_devs) AS flagged_devs,
    (SELECT COUNT(*) FROM flagged_funders) AS flagged_funders,
    (SELECT COUNT(*) FROM alerts) AS alerts,
    (SELECT COUNT(*) FROM scans) AS scans,
    (SELECT COUNT(*) FROM launches WHERE migrated=1) AS migrated,
    (SELECT COUNT(*) FROM community_reports) AS community_reports`);
  return r ?? { launches: 0, flagged_devs: 0, flagged_funders: 0, alerts: 0, scans: 0, migrated: 0, community_reports: 0 };
}

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** True if s is a base58 string that decodes to exactly 32 bytes (a Solana address). */
export function isSolanaAddress(s: unknown): s is string {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return false;
  let n = 0n;
  for (const ch of s) {
    const i = B58_ALPHABET.indexOf(ch);
    if (i < 0) return false;
    n = n * 58n + BigInt(i);
  }
  let bytes = 0;
  while (n > 0n) { bytes++; n >>= 8n; }
  let leading = 0;
  for (const ch of s) { if (ch === "1") leading++; else break; }
  return leading + bytes === 32;
}

export function pj<T = any>(s: unknown, fallback: T): T { try { return s ? JSON.parse(String(s)) : fallback; } catch { return fallback; } }

export interface CommunityReport {
  id: number; mint: string; reason: string; note: string | null; evidenceUrl: string | null;
  verified: boolean; trapScore: number | null; flags: any[]; createdAt: number;
}
function reportRow(r: any): CommunityReport {
  return { id: r.id, mint: r.mint, reason: r.reason, note: r.note ?? null, evidenceUrl: r.evidence_url ?? null,
    verified: !!r.verified, trapScore: r.trap_score ?? null, flags: pj(r.flags_json, []), createdAt: r.created_at };
}

export async function addCommunityReport(db: D1Database, r: { mint: string; reason: string; note?: string | null; evidenceUrl?: string | null; verified: boolean; trapScore?: number | null; flags?: unknown }): Promise<CommunityReport> {
  const res = await run(db, "INSERT INTO community_reports (mint,reason,note,evidence_url,verified,trap_score,flags_json,created_at) VALUES (?,?,?,?,?,?,?,?)",
    r.mint, r.reason, r.note ?? null, r.evidenceUrl ?? null, r.verified ? 1 : 0, r.trapScore ?? null, JSON.stringify(r.flags ?? []), Date.now());
  const row = await first(db, "SELECT * FROM community_reports WHERE id=?", Number(res.meta.last_row_id));
  return reportRow(row);
}

export async function getCommunityReports(db: D1Database, mint: string, limit = 25): Promise<CommunityReport[]> {
  return (await all(db, "SELECT * FROM community_reports WHERE mint=? ORDER BY id DESC LIMIT ?", mint, limit)).map(reportRow);
}

export async function getRecentReports(db: D1Database, limit = 25, verifiedOnly = false): Promise<CommunityReport[]> {
  const sql = "SELECT * FROM community_reports " + (verifiedOnly ? "WHERE verified=1 " : "") + "ORDER BY id DESC LIMIT ?";
  return (await all(db, sql, limit)).map(reportRow);
}

export async function getRecentAlerts(db: D1Database, limit = 25) {
  return (await all(db, `SELECT a.id,a.mint,a.symbol,a.name,a.trigger_type,a.trap_score,a.flags_json,a.formatted_alert,a.created_at
    FROM alerts a WHERE a.id = (SELECT MAX(id) FROM alerts b WHERE b.mint=a.mint) ORDER BY a.id DESC LIMIT ?`, limit))
    .map((a) => ({ id: a.id, mint: a.mint, symbol: a.symbol, name: a.name, trigger: a.trigger_type, trapScore: a.trap_score,
      flags: pj(a.flags_json, []), formatted: a.formatted_alert, createdAt: a.created_at }));
}

export type VerdictStatus = "TRAP" | "CAUTION" | "CLEAN" | "UNKNOWN";

export interface MintVerdict {
  mint: string;
  status: VerdictStatus;
  trapScore: number | null;
  symbol: string | null;
  name: string | null;
  devWallet: string | null;
  devFunder: string | null;
  flags: { code: string; text: string; weight?: number }[];
  communityReports: { total: number; verified: number; recent: CommunityReport[] };
  scanned: boolean;
  lastScanAt: number | null;
  checkedAt: number;
  links: { pumpfun: string | null; solscan: string; dexscreener: string };
  scanMode: "pumpfun" | "universal" | null;
  positives: { code: string; text: string; weight?: number }[];
  tokenStandard: string | null;
  venue: string | null;
  isPumpfun: boolean | null;
  universal: any;
}

export const getLatestScan = (db: D1Database, mint: string) =>
  first(db, "SELECT id,mint,trigger_type,trap_score,alerted,result_json,created_at FROM scans WHERE mint=? ORDER BY id DESC LIMIT 1", mint);

/** Dev funder: from the stored scan result (Worker scans save funders), else the carried-over scan files, else the flagged_funders watchlist. */
function lookupDevFunder(mint: string, dev: string | null, scanRes: any): string | null {
  const traced: any[] = scanRes?.funders?.traced || [];
  if (traced.length) {
    const t = traced.find((x: any) => x.wallet === (dev || scanRes.dev)) || traced[0];
    if (t?.funder && !t.cexOrSystem) return t.funder;
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(DEV_FUNDERS, mint)) return DEV_FUNDERS[mint] ?? null;
  return null;
}

export async function getMintVerdict(db: D1Database, mint: string): Promise<MintVerdict> {
  const [launch, scan, alert, reports] = await Promise.all([
    getLaunch(db, mint),
    getLatestScan(db, mint),
    first(db, "SELECT * FROM alerts WHERE mint=? ORDER BY id DESC LIMIT 1", mint),
    getCommunityReports(db, mint, 25),
  ]);
  const verifiedReports = reports.filter((r) => r.verified).length;

  const scanRes = scan ? pj<any>(scan.result_json, {}) : {};
  let flags: any[] = scan ? (scanRes.flags || []) : alert ? pj(alert.flags_json, []) : [];
  let trapScore: number | null = scan ? scan.trap_score : alert ? alert.trap_score : null;
  const dev: string | null = launch?.dev_wallet ?? scanRes.dev ?? null;

  const scannedAny = !!scan || !!alert;
  const extra: any[] = [];
  const flaggedDev = dev ? await getFlaggedDev(db, dev) : null;
  if (flaggedDev) {
    const prior = pj<string[]>(flaggedDev.offense_mints_json, []).filter((m) => m !== mint);
    if (prior.length || !scannedAny) extra.push({ code: "repeat_dev", weight: 35, text: "REPEAT OFFENDER dev on watchlist (" + flaggedDev.offense_count + " bust" + (flaggedDev.offense_count > 1 ? "s" : "") + ", last $" + (flaggedDev.last_symbol || "?") + ")" });
  }
  if (launch?.clone_of) extra.push({ code: "clone", weight: 12, text: "Flagged as clone of " + launch.clone_of });
  const ff = (await all(db, "SELECT wallet, offense_mints_json, linked_devs_json FROM flagged_funders"))
    .filter((r) => pj<string[]>(r.offense_mints_json, []).includes(mint) || (dev && pj<string[]>(r.linked_devs_json, []).includes(dev)));
  const devFunder = lookupDevFunder(mint, dev, scanRes) || (ff[0]?.wallet ?? null);
  if (ff.length && !flags.some((f: any) => f.code === "known_funder")) {
    const other = pj<string[]>(ff[0].offense_mints_json, []).filter((m) => m !== mint);
    if (other.length) extra.push({ code: "known_funder", weight: 30, text: "Dev linked to watchlisted funder (" + other.length + " other bust" + (other.length > 1 ? "s" : "") + ")" });
  }
  const codes = new Set(flags.map((f: any) => f.code));
  flags = [...flags, ...extra.filter((e) => !codes.has(e.code))];
  if (trapScore === null && extra.length) trapScore = Math.min(100, extra.reduce((s, f) => s + (f.weight || 0), 0));

  const hard = new Set(["bundle", "shared_funder", "linked_wallets", "known_funder", "repeat_dev", "dev_dumped", "clone_image"]);
  const scanned = scannedAny;
  let status: VerdictStatus;
  if ((scan && scan.alerted) || (alert && !scan) || flags.some((f: any) => hard.has(f.code)) || (trapScore ?? 0) >= 50 || verifiedReports > 0) status = "TRAP";
  else if (flags.length || (trapScore ?? 0) >= 20 || reports.length > 0) status = "CAUTION";
  else if (scanned) status = "CLEAN";
  else status = "UNKNOWN";

  const universal = !!scan && scanRes.mode === "universal";
  const isPump = universal ? !!scanRes.isPumpfun : (!!scan || !!launch || !!alert || mint.endsWith("pump"));

  return {
    mint, status, trapScore,
    symbol: launch?.symbol ?? alert?.symbol ?? scanRes.symbol ?? null,
    name: launch?.name ?? alert?.name ?? scanRes.name ?? null,
    devWallet: dev, devFunder, flags,
    communityReports: { total: reports.length, verified: verifiedReports, recent: reports.slice(0, 10) },
    scanned, lastScanAt: scan?.created_at ?? alert?.created_at ?? null,
    checkedAt: Date.now(),
    links: { pumpfun: isPump ? "https://pump.fun/coin/" + mint : null, solscan: "https://solscan.io/token/" + mint, dexscreener: "https://dexscreener.com/solana/" + mint },
    scanMode: scan ? (universal ? "universal" : "pumpfun") : null,
    positives: universal ? (scanRes.positives || []) : [],
    tokenStandard: scanRes.tokenStandard ?? null,
    venue: scanRes.venue ?? (isPump && scan ? "pump.fun" : null),
    isPumpfun: scan ? isPump : null,
    universal: universal ? (scanRes.universal ?? null) : null,
  };
}

export async function getWatchlistSummary(db: D1Database, limit = 25) {
  const flaggedDevs = (await all(db, "SELECT * FROM flagged_devs ORDER BY offense_count DESC, last_seen DESC LIMIT ?", limit)).map((r) => ({
    wallet: r.wallet, offenseCount: r.offense_count, reasons: pj(r.reasons_json, []), lastMint: r.last_mint, lastSymbol: r.last_symbol,
    offenseMints: pj(r.offense_mints_json, []), firstSeen: r.first_seen, lastSeen: r.last_seen }));
  const repeatFunders = (await all(db, "SELECT * FROM flagged_funders ORDER BY offense_count DESC, last_seen DESC LIMIT ?", limit)).map((r) => ({
    wallet: r.wallet, offenseCount: r.offense_count, linkedDevs: pj(r.linked_devs_json, []), lastMint: r.last_mint,
    offenseMints: pj(r.offense_mints_json, []), firstSeen: r.first_seen, lastSeen: r.last_seen }));
  const c = await counts(db);
  const rc = await first<Row>(db, "SELECT COUNT(*) AS n, SUM(verified) AS v, COUNT(DISTINCT mint) AS m FROM community_reports");
  return {
    summary: { launches: c.launches, flagged_devs: c.flagged_devs, flagged_funders: c.flagged_funders, alerts: c.alerts, scans: c.scans,
      community_reports: rc?.n ?? 0, verified_reports: rc?.v || 0, reported_mints: rc?.m ?? 0 },
    flaggedDevs, repeatFunders,
    recentAlerts: await getRecentAlerts(db, limit),
    communityReports: await getRecentReports(db, limit, false),
    verifiedCommunityReports: await getRecentReports(db, limit, true),
    generatedAt: Date.now(),
  };
}

export async function healthCounts(db: D1Database) {
  const c = await counts(db);
  return { launches: c.launches, flagged_devs: c.flagged_devs, flagged_funders: c.flagged_funders, alerts: c.alerts, scans: c.scans,
    community_reports: c.community_reports as number };
}

// ---- D1-backed RPC credit guardrails (shared across every edge isolate) ----
export const RESCAN_COOLDOWN_SEC = 900;
export const PER_IP_HOURLY_LIMIT = 5;
export const DAILY_GLOBAL_CAP = 700;

export const utcDay = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
export const utcHour = (t = Date.now()) => new Date(t).toISOString().slice(0, 13);

/** Atomically take one slot from today's global live-scan budget. False once the daily cap is used up. */
export async function reserveDailyLiveScan(db: D1Database, day: string, cap = DAILY_GLOBAL_CAP): Promise<boolean> {
  const r = await run(db, `INSERT INTO rpc_daily_usage (day, live_scans) VALUES (?, 1)
    ON CONFLICT(day) DO UPDATE SET live_scans = live_scans + 1 WHERE live_scans < ?`, day, cap);
  return Number(r.meta?.changes ?? 0) > 0;
}
export async function refundDailyLiveScan(db: D1Database, day: string) {
  await run(db, "UPDATE rpc_daily_usage SET live_scans = live_scans - 1 WHERE day=? AND live_scans > 0", day);
}
export async function dailyLiveScans(db: D1Database, day: string): Promise<number> {
  const r = await first(db, "SELECT live_scans FROM rpc_daily_usage WHERE day=?", day);
  return Number(r?.live_scans ?? 0);
}

/** Atomically count one live scan for this IP hash in the UTC hour. False once the per-IP hourly limit is used up. */
export async function reserveIpLiveScan(db: D1Database, ipHash: string, hour: string, limit = PER_IP_HOURLY_LIMIT): Promise<boolean> {
  const r = await run(db, `INSERT INTO rpc_ip_usage (ip_hash, hour_bucket, count) VALUES (?, ?, 1)
    ON CONFLICT(ip_hash, hour_bucket) DO UPDATE SET count = count + 1 WHERE count < ?`, ipHash, hour, limit);
  return Number(r.meta?.changes ?? 0) > 0;
}

// ---- Cached flags index for the browser extension (0 RPC: pure D1 reads) ----
export type FlagIndexStatus = "TRAP" | "WARN" | "CLEAN";
export interface FlagIndexEntry { status: FlagIndexStatus; score: number | null; symbol: string | null; flag: string }

function shortFlag(s: string, max = 96): string {
  s = String(s || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}

/**
 * Compact map of recently scanned / flagged mints, using the same status rules as getMintVerdict
 * (CAUTION is exposed as WARN). Ordered TRAP, then WARN, then CLEAN, most recent first within each; capped at `limit`.
 */
export async function getFlagsIndex(db: D1Database, limit = 1000): Promise<{ updatedAt: number; count: number; mints: Record<string, FlagIndexEntry> }> {
  const [scans, alerts, reports, launches, fdevs, ffunders] = await Promise.all([
    all(db, `SELECT s.mint, s.trap_score, s.alerted, s.result_json, s.created_at FROM scans s
      WHERE s.id = (SELECT MAX(id) FROM scans x WHERE x.mint = s.mint) ORDER BY s.id DESC LIMIT ?`, limit * 2),
    all(db, `SELECT a.mint, a.symbol, a.trap_score, a.flags_json, a.created_at FROM alerts a
      WHERE a.id = (SELECT MAX(id) FROM alerts b WHERE b.mint = a.mint) ORDER BY a.id DESC LIMIT ?`, limit * 2),
    all(db, "SELECT mint, COUNT(*) AS total, SUM(verified) AS verified, MAX(created_at) AS last_at FROM community_reports GROUP BY mint"),
    all(db, "SELECT mint, symbol, dev_wallet, clone_of FROM launches"),
    all(db, "SELECT wallet, offense_count, last_symbol, offense_mints_json FROM flagged_devs"),
    all(db, "SELECT wallet, offense_mints_json, linked_devs_json FROM flagged_funders"),
  ]);

  const scanBy = new Map<string, any>(scans.map((r) => [r.mint, r]));
  const alertBy = new Map<string, any>(alerts.map((r) => [r.mint, r]));
  const repBy = new Map<string, any>(reports.map((r) => [r.mint, r]));
  const launchBy = new Map<string, any>(launches.map((r) => [r.mint, r]));
  const fdevBy = new Map<string, any>(fdevs.map((r) => [r.wallet, r]));

  const order: string[] = [];
  const seen = new Set<string>();
  for (const r of [...scans, ...alerts, ...reports]) if (r.mint && !seen.has(r.mint)) { seen.add(r.mint); order.push(r.mint); }

  const hard = new Set(["bundle", "shared_funder", "linked_wallets", "known_funder", "repeat_dev", "dev_dumped", "clone_image"]);
  const ranked: { mint: string; e: FlagIndexEntry; t: number; rank: number }[] = [];
  for (const mint of order) {
    const scan = scanBy.get(mint), alert = alertBy.get(mint), rep = repBy.get(mint), launch = launchBy.get(mint);
    const scanRes = scan ? pj<any>(scan.result_json, {}) : {};
    let flags: any[] = scan ? (scanRes.flags || []) : alert ? pj(alert.flags_json, []) : [];
    let score: number | null = scan ? scan.trap_score : alert ? alert.trap_score : null;
    const dev: string | null = launch?.dev_wallet ?? scanRes.dev ?? null;
    const scannedAny = !!scan || !!alert;
    const extra: any[] = [];
    const fd = dev ? fdevBy.get(dev) : null;
    if (fd) {
      const prior = pj<string[]>(fd.offense_mints_json, []).filter((m) => m !== mint);
      if (prior.length || !scannedAny) extra.push({ code: "repeat_dev", weight: 35, text: "REPEAT OFFENDER dev on watchlist (" + fd.offense_count + " bust" + (fd.offense_count > 1 ? "s" : "") + ")" });
    }
    if (launch?.clone_of) extra.push({ code: "clone", weight: 12, text: "Flagged as clone of " + launch.clone_of });
    const ff = ffunders.filter((r) => pj<string[]>(r.offense_mints_json, []).includes(mint) || (dev && pj<string[]>(r.linked_devs_json, []).includes(dev)));
    if (ff.length && !flags.some((f: any) => f.code === "known_funder")) {
      const other = pj<string[]>(ff[0].offense_mints_json, []).filter((m) => m !== mint);
      if (other.length) extra.push({ code: "known_funder", weight: 30, text: "Dev linked to watchlisted funder (" + other.length + " other bust" + (other.length > 1 ? "s" : "") + ")" });
    }
    const codes = new Set(flags.map((f: any) => f.code));
    flags = [...flags, ...extra.filter((e) => !codes.has(e.code))];
    if (score === null && extra.length) score = Math.min(100, extra.reduce((s, f) => s + (f.weight || 0), 0));
    const total = rep ? Number(rep.total) || 0 : 0, verified = rep ? Number(rep.verified) || 0 : 0;

    let status: FlagIndexStatus | null;
    if ((scan && scan.alerted) || (alert && !scan) || flags.some((f: any) => hard.has(f.code)) || (score ?? 0) >= 50 || verified > 0) status = "TRAP";
    else if (flags.length || (score ?? 0) >= 20 || total > 0) status = "WARN";
    else if (scannedAny) status = "CLEAN";
    else status = null;
    if (!status) continue;

    const top = [...flags].sort((a, b) => (b.weight || 0) - (a.weight || 0))[0];
    let flag = top ? String(top.text || top.code) : "";
    if (!flag && total) flag = total + " community report" + (total > 1 ? "s" : "") + (verified ? " (" + verified + " verified)" : "");
    if (!flag) flag = status === "CLEAN" ? "No traps flagged" : "Risk signals detected";
    const symbol = launch?.symbol ?? alert?.symbol ?? scanRes.symbol ?? null;
    const t = Math.max(Number(scan?.created_at) || 0, Number(alert?.created_at) || 0, Number(rep?.last_at) || 0);
    ranked.push({ mint, e: { status, score: score == null ? null : Number(score), symbol: symbol ? String(symbol).slice(0, 24) : null, flag: shortFlag(flag) },
      t, rank: status === "TRAP" ? 0 : status === "WARN" ? 1 : 2 });
  }
  ranked.sort((a, b) => a.rank - b.rank || b.t - a.t);
  const mints: Record<string, FlagIndexEntry> = {};
  for (const r of ranked.slice(0, limit)) mints[r.mint] = r.e;
  return { updatedAt: Date.now(), count: Object.keys(mints).length, mints };
}
