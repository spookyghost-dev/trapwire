// TrapWire by Spookyghost — Universal Solana Mint Scan: any SPL / Token-2022 mint (authorities, Token-2022 trap
// extensions, LP-aware holder concentration, deployer/funder watchlist, DexScreener enrichment). Low RPC (~4-8 calls).
// Read-only: only JSON-RPC reads and the public DexScreener API. Never signs or sends transactions.
import { RpcClient, newStats, cuOf, type RpcStats } from "./rpc";
import { getLaunch, getFlaggedDev, getFlaggedFunder, insertScan, isIgnored, IGNORE_WALLETS, pj } from "./db";
import { findPda, pumpBondingCurve } from "./pda";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const METAPLEX = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const TX_OPTS = { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 };
const MAX_DEPLOYER_PAGES = 2; // ~2,000 signatures; beyond that the mint is "established / high-tx history"

/** Program-owned accounts that custody pooled liquidity (LP vaults), so they aren't counted as whale wallets. */
const AMM_PROGRAMS: Record<string, string> = {
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM",
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C": "Raydium CPMM",
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK": "Raydium CLMM",
  "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj": "Raydium LaunchLab",
  "routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS": "Raydium router",
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc": "Orca Whirlpool",
  "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP": "Orca v2",
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo": "Meteora DLMM",
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB": "Meteora DAMM",
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG": "Meteora DAMM v2",
  "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN": "Meteora DBC",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA": "PumpSwap",
  [PUMP_PROGRAM]: "pump.fun bonding curve",
  "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY": "Phoenix",
  "opnb2LAfJYbRMAHHvqjCwQxanZn7ReEHp1k81EohpZb": "OpenBook v2",
  "srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX": "OpenBook",
  "FLUXubRmkEi2q6K3Y9kBPg9248ggaZVsoSFhtJHSrm1X": "FluxBeam",
  "boop8hVGQGqehUK2iVEMEnMrL5RbjywRzHKBmBE7ry4": "Boop",
  "HEAVENoP2qxoeuF8Dj2oT1GHEnu49U5mJYkdeC8BAX2o": "Heaven",
};
const BURN_OWNERS: Record<string, string> = {
  "1nc1nerator11111111111111111111111111111111": "incinerator (burn)",
};
const DEX_LABELS: Record<string, string> = {
  raydium: "Raydium", pumpswap: "PumpSwap", pumpfun: "pump.fun", meteora: "Meteora", orca: "Orca", launchlab: "LaunchLab",
  fluxbeam: "FluxBeam", phoenix: "Phoenix", lifinity: "Lifinity", boop: "Boop", heaven: "Heaven", bonk: "Bonk", believe: "Believe",
};

export class NotAMintError extends Error {}

type Flag = { code: string; text: string; weight: number };
export interface UniversalResult {
  mint: string; trigger: string; mode: "universal"; name: string | null; symbol: string | null; dev: string | null;
  flags: Flag[]; positives: Flag[]; trapScore: number; alert: boolean; throttled: string[]; notes: string[];
  rpcCalls: Record<string, number>; rpcRetries429: number; cu: number; latencyMs: number; formatted: string;
  universal: any; isPumpfun: boolean; tokenStandard: string; venue: string | null;
}

const short = (w: string | null | undefined) => (w ? w.slice(0, 4) + "…" + w.slice(-4) : "?");
const pct = (x: number) => (x * 100).toFixed(1) + "%";
const keyOf = (k: any): string => (typeof k === "string" ? k : k.pubkey);
const usd = (n: number) => n >= 1e9 ? "$" + (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? "$" + (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? "$" + (n / 1e3).toFixed(1) + "k" : "$" + n.toFixed(0);
const dexLabel = (id: string | null | undefined) => (id ? DEX_LABELS[id] || id.charAt(0).toUpperCase() + id.slice(1) : null);
function ageText(ms: number) {
  const s = ms / 1000;
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m";
  if (s < 86400) return Math.round(s / 3600) + "h";
  return Math.round(s / 86400) + "d";
}

async function fetchDexScreener(mint: string): Promise<any> {
  const headers = { accept: "application/json", "user-agent": "TrapWire/0.2 (Spookyghost)" };
  const urls = ["https://api.dexscreener.com/latest/dex/tokens/" + mint, "https://api.dexscreener.com/token-pairs/v1/solana/" + mint];
  let lastErr = "";
  const deadline = Date.now() + 4500;
  for (const url of urls) {
    const left = deadline - Date.now();
    if (left < 500) break;
    try {
      // Cloudflare edge cache: repeated lookups of the same mint hit DexScreener's CDN cache instead of re-querying.
      const r = await fetch(url, { signal: AbortSignal.timeout(Math.min(3000, left)), headers, cf: { cacheTtl: 120, cacheEverything: true } } as RequestInit);
      if (!r.ok) { lastErr = "DexScreener HTTP " + r.status; continue; }
      const j: any = await r.json();
      const arr: any[] = Array.isArray(j) ? j : (j?.pairs || []);
      const pairs = arr.filter((p) => p?.chainId === "solana" && (p?.baseToken?.address === mint || p?.quoteToken?.address === mint));
      return { ok: true, pairs };
    } catch (e: any) {
      lastErr = "DexScreener unavailable: " + String(e?.message || e).slice(0, 80);
    }
  }
  // DexScreener rate-limits Cloudflare Worker egress (HTTP 429). Fall back to GeckoTerminal's free public API (0 RPC)
  // and normalize its pools into the DexScreener pair shape.
  try {
    const r = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + mint + "/pools?page=1", { signal: AbortSignal.timeout(3000), headers: { accept: "application/json" }, cf: { cacheTtl: 120, cacheEverything: true } } as RequestInit);
    if (r.ok) {
      const j: any = await r.json();
      const pairs = ((j?.data || []) as any[]).map((g) => {
        const a = g?.attributes || {};
        const baseId: string = g?.relationships?.base_token?.data?.id || "";
        const quoteId: string = g?.relationships?.quote_token?.data?.id || "";
        const isBase = baseId === "solana_" + mint;
        const sym = String(a.name || "").split(" / ")[isBase ? 0 : 1]?.trim() || null;
        const dexId = String(g?.relationships?.dex?.data?.id || "").replace(/-/g, "").replace(/^pumpswap.*$/, "pumpswap").replace(/^pumpfun.*$/, "pumpfun");
        return {
          chainId: "solana", dexId: dexId || null, url: a.address ? "https://dexscreener.com/solana/" + a.address : null, pairAddress: a.address ?? null,
          baseToken: { address: (isBase ? baseId : quoteId).replace(/^solana_/, ""), symbol: sym },
          quoteToken: { address: (isBase ? quoteId : baseId).replace(/^solana_/, "") },
          liquidity: { usd: a.reserve_in_usd != null ? Number(a.reserve_in_usd) : undefined },
          marketCap: a.market_cap_usd != null ? Number(a.market_cap_usd) : null, fdv: a.fdv_usd != null ? Number(a.fdv_usd) : null,
          pairCreatedAt: a.pool_created_at ? Date.parse(a.pool_created_at) : null,
          volume: { h24: a.volume_usd?.h24 != null ? Number(a.volume_usd.h24) : null },
        };
      }).filter((p) => p.baseToken.address === mint || p.quoteToken.address === mint);
      return { ok: true, pairs, source: "GeckoTerminal", dexError: lastErr };
    }
    lastErr += "; GeckoTerminal HTTP " + r.status;
  } catch (e: any) {
    lastErr += "; GeckoTerminal unavailable";
  }
  // Both DexScreener and GeckoTerminal rate-limit Cloudflare Worker egress (HTTP 429): last fallback is Jupiter's free
  // token API (0 RPC), which also carries the dev wallet, launchpad and pool addresses.
  try {
    const r = await fetch("https://lite-api.jup.ag/tokens/v2/search?query=" + mint, { signal: AbortSignal.timeout(3000), headers: { accept: "application/json" }, cf: { cacheTtl: 120, cacheEverything: true } } as RequestInit);
    if (r.ok) {
      const arr: any[] = await r.json();
      const t = (arr || []).find((x) => x?.id === mint);
      if (t) return { ok: true, pairs: [], source: "Jupiter", jup: t, dexError: lastErr };
      return { ok: true, pairs: [], source: "Jupiter", jup: null, dexError: lastErr };
    }
    lastErr += "; Jupiter HTTP " + r.status;
  } catch (e: any) {
    lastErr += "; Jupiter unavailable";
  }
  return { ok: false, error: lastErr || "DexScreener unavailable", pairs: [] };
}

function summarizeDex(mint: string, dx: any) {
  const pairs: any[] = dx.pairs || [];
  if (!pairs.length) return { found: false, ok: dx.ok, source: null, error: dx.error ?? null, pairAddresses: [] as string[], hasPumpfunPair: false };
  const base = pairs.filter((p) => p?.baseToken?.address === mint);
  const pool = base.length ? base : pairs;
  const liq = (p: any) => Number(p?.liquidity?.usd ?? 0);
  const sorted = [...pool].sort((a, b) => liq(b) - liq(a));
  // Prefer a real AMM pool over the pump.fun bonding-curve "pair" when both exist.
  const primary = sorted.find((p) => p.dexId !== "pumpfun") || sorted[0];
  const tok = primary?.baseToken?.address === mint ? primary.baseToken : primary.quoteToken;
  const created = pool.map((p) => Number(p.pairCreatedAt || 0)).filter(Boolean);
  const totalLiq = sorted.filter((p) => p.dexId !== "pumpfun").reduce((s, p) => s + liq(p), 0);
  return {
    found: true, ok: true, source: dx.source || "DexScreener",
    symbol: tok?.symbol ?? null, name: tok?.name ?? null,
    dexId: primary?.dexId ?? null, dex: dexLabel(primary?.dexId),
    pairAddress: primary?.pairAddress ?? null, pairUrl: primary?.url ?? null,
    liquidityUsd: primary?.dexId === "pumpfun" ? null : liq(primary),
    totalLiquidityUsd: totalLiq || null,
    marketCap: primary?.marketCap ?? null, fdv: primary?.fdv ?? null, priceUsd: primary?.priceUsd ?? null,
    pairCreatedAt: created.length ? Math.min(...created) : (primary?.pairCreatedAt ?? null),
    volume24h: primary?.volume?.h24 ?? null,
    pairCount: pairs.length,
    dexes: [...new Set(pairs.map((p) => dexLabel(p.dexId)).filter(Boolean))],
    pairAddresses: [...new Set(pairs.map((p) => p.pairAddress).filter(Boolean))] as string[],
    hasPumpfunPair: pairs.some((p) => p.dexId === "pumpfun"),
  };
}

/** Cheap pump.fun detection: the pump bonding-curve PDA exists and is owned by the pump.fun program (1 RPC call). */
export async function detectPumpfun(rpc: RpcClient, mint: string): Promise<{ isPump: boolean; curve: string | null; error?: string }> {
  try {
    const curve = await pumpBondingCurve(mint);
    const ai = await rpc.call<any>("getAccountInfo", [curve, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
    return { isPump: ai?.value?.owner === PUMP_PROGRAM, curve };
  } catch (e: any) {
    return { isPump: false, curve: null, error: String(e?.message || e) };
  }
}

async function readMetaplex(rpc: RpcClient, mint: string, notes: string[]) {
  try {
    const { pda } = await findPda([new TextEncoder().encode("metadata"), b58(METAPLEX), b58(mint)], METAPLEX);
    const ai = await rpc.call<any>("getAccountInfo", [pda, { encoding: "base64" }]);
    const v = ai?.value;
    if (!v?.data?.[0] || v.owner !== METAPLEX) return null;
    const buf = Uint8Array.from(atob(v.data[0]), (c) => c.charCodeAt(0));
    if (buf.length < 1 + 32 + 32 + 4) return null;
    let o = 1;
    const updateAuthority = b58e(buf.slice(o, o + 32)); o += 32;
    o += 32; // mint
    const str = () => { const len = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16) | (buf[o + 3] << 24); o += 4; const s = new TextDecoder().decode(buf.slice(o, o + len)).replace(/\0+$/g, "").trim(); o += len; return s; };
    const name = str(), symbol = str(), uri = str();
    return { updateAuthority, name: name || null, symbol: symbol || null, uri: uri || null };
  } catch (e: any) {
    notes.push("metadata lookup skipped: " + String(e?.message || e).slice(0, 80));
    return null;
  }
}

const B58A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) { const i = B58A.indexOf(c); if (i < 0) throw new Error("invalid base58"); n = n * 58n + BigInt(i); }
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  let z = 0; for (const c of s) { if (c === "1") z++; else break; }
  return new Uint8Array([...new Array(z).fill(0), ...bytes]);
}
function b58e(b: Uint8Array): string {
  let n = 0n; for (const x of b) n = (n << 8n) | BigInt(x);
  let s = ""; while (n > 0n) { s = B58A[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x === 0) s = "1" + s; else break; }
  return s;
}

export async function universalScan(db: D1Database, rpcUrl: string, mint: string, trigger: string, opts: { isPumpfun?: boolean; notes?: string[]; budgetMs?: number } = {}): Promise<UniversalResult> {
  const t0 = Date.now();
  const stats: RpcStats = newStats();
  const rpc = new RpcClient(rpcUrl, stats, 40, t0 + (opts.budgetMs ?? 30_000));
  const throttled: string[] = [];
  const notes: string[] = [...(opts.notes || [])];
  const flags: Flag[] = [];
  const positives: Flag[] = [];
  const isPumpfun = !!opts.isPumpfun;

  // DexScreener runs in parallel (0 RPC credits).
  const dexP = fetchDexScreener(mint);

  // 1) Mint account inspection
  const ai = await rpc.call<any>("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
  const acct = ai?.value;
  if (!acct) throw new NotAMintError("Address is not a Solana token mint (account not found on Solana)");
  const program: string = acct.owner;
  const parsed = acct.data?.parsed;
  if ((program !== TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM) || parsed?.type !== "mint") {
    throw new NotAMintError("Address is not a Solana token mint" + (acct.executable ? " (it is a program)" : parsed?.type ? " (it is a token " + parsed.type + ", not a mint)" : " (account is owned by " + short(program) + ")"));
  }
  const info = parsed.info || {};
  const isT22 = program === TOKEN_2022_PROGRAM;
  const tokenStandard = isT22 ? "Token-2022" : "SPL";
  const decimals = Number(info.decimals ?? 0);
  const supplyRaw = Number(info.supply ?? 0);
  const supply = supplyRaw / 10 ** decimals;
  const mintAuthority: string | null = info.mintAuthority ?? null;
  const freezeAuthority: string | null = info.freezeAuthority ?? null;
  const exts: any[] = Array.isArray(info.extensions) ? info.extensions : [];
  const extOf = (n: string) => exts.find((e) => e?.extension === n)?.state;
  const t22meta = extOf("tokenMetadata");

  // 2) Top holders
  let largest: any[] = [];
  try {
    const la = await rpc.call<any>("getTokenLargestAccounts", [mint]);
    largest = (la?.value || []).slice(0, 10);
  } catch (e: any) { throttled.push("top holders: " + e.message); }

  // Deployer from D1 if this mint is a known launch (0 RPC)
  const launch = await getLaunch(db, mint);
  let dev: string | null = launch?.dev_wallet ?? null;
  let devSource: string | null = dev ? "TrapWire launch records" : null;

  // Metaplex metadata for classic SPL mints (name/symbol/update authority), 1 call
  let meta: any = null;
  if (!isT22 || !t22meta) meta = await readMetaplex(rpc, mint, notes);

  // 3) One batched getMultipleAccounts: top token accounts (owners) + Metaplex update authority (is it a program/PDA?)
  const ua: string | null = t22meta ? (t22meta.updateAuthority ?? null) : (meta?.updateAuthority ?? null);
  const batch = [...largest.map((t) => t.address), ...(ua ? [ua] : [])];
  let batchRes: any[] = [];
  if (batch.length) {
    try { batchRes = (await rpc.call<any>("getMultipleAccounts", [batch, { encoding: "jsonParsed" }]))?.value || []; }
    catch (e: any) { throttled.push("holder owners: " + e.message); }
  }
  const uaInfo = ua ? batchRes[largest.length] : null;
  const rows = largest.map((t, i) => {
    const owner = batchRes[i]?.data?.parsed?.info?.owner || null;
    const amount = Number(t.uiAmountString ?? t.uiAmount ?? 0);
    return { account: t.address as string, owner: owner as string | null, amount, pct: supply > 0 ? amount / supply : 0, kind: "wallet" as string, label: null as string | null };
  });

  const dx = await dexP;
  let dex = summarizeDex(mint, dx);
  if (!dex.found && dx.jup) {
    const t = dx.jup;
    const poolIds = [t.graduatedPool, t.firstPool?.id].filter((x: any) => typeof x === "string" && x !== mint);
    const createdIso = t.firstPool?.createdAt || t.createdAt || null;
    const venueName = t.launchpad ? (t.launchpad === "pump.fun" ? (t.graduatedPool ? "PumpSwap" : "pump.fun") : String(t.launchpad)) : null;
    dex = { found: true, ok: true, source: "Jupiter", symbol: t.symbol ?? null, name: t.name ?? null, dexId: venueName ? venueName.toLowerCase() : null, dex: venueName,
      pairAddress: poolIds[0] ?? null, pairUrl: null, liquidityUsd: t.liquidity ?? null, totalLiquidityUsd: t.liquidity ?? null, marketCap: t.mcap ?? t.fdv ?? null, fdv: t.fdv ?? null,
      priceUsd: t.usdPrice ?? null, pairCreatedAt: createdIso ? Date.parse(createdIso) : null, volume24h: null, pairCount: poolIds.length, dexes: venueName ? [venueName] : [],
      pairAddresses: poolIds, hasPumpfunPair: t.launchpad === "pump.fun", dev: typeof t.dev === "string" ? t.dev : null, holderCount: t.holderCount ?? null } as any;
  } else if (dex.found && dx.jup?.dev) (dex as any).dev = dx.jup.dev;
  const pairSet = new Set<string>(dex.pairAddresses || []);

  // LP classification: owner is a known pair, a burn address, or a program-owned (PDA) vault of an AMM.
  const owners = [...new Set(rows.map((r) => r.owner).filter(Boolean))] as string[];
  const ownerInfo = new Map<string, any>();
  if (owners.length) {
    try {
      const oi = (await rpc.call<any>("getMultipleAccounts", [owners, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]))?.value || [];
      owners.forEach((o, i) => ownerInfo.set(o, oi[i]));
    } catch (e: any) { throttled.push("LP check: " + e.message); }
  }
  for (const r of rows) {
    const o = r.owner;
    if (!o) continue;
    if (BURN_OWNERS[o]) { r.kind = "burn"; r.label = BURN_OWNERS[o]; continue; }
    if (pairSet.has(o) || pairSet.has(r.account)) { r.kind = "lp"; r.label = (dex.dex || "DEX") + " pool"; continue; }
    const prog = ownerInfo.get(o)?.owner;
    if (prog && prog !== "11111111111111111111111111111111") {
      if (AMM_PROGRAMS[prog]) { r.kind = "lp"; r.label = AMM_PROGRAMS[prog] + " pool"; }
      else if (prog !== TOKEN_PROGRAM && prog !== TOKEN_2022_PROGRAM) { r.kind = "program"; r.label = "program-owned vault " + short(prog); }
    }
  }
  const sum = (arr: typeof rows) => arr.reduce((s, r) => s + r.pct, 0);
  const nonLp = rows.filter((r) => r.kind === "wallet");
  const holders = {
    supply, decimals,
    top: rows,
    top1Pct: rows[0]?.pct ?? 0, top5Pct: sum(rows.slice(0, 5)), top10Pct: sum(rows),
    top1NonLpPct: nonLp[0]?.pct ?? 0, top5NonLpPct: sum(nonLp.slice(0, 5)), top10NonLpPct: sum(nonLp),
    lpPct: sum(rows.filter((r) => r.kind === "lp")), burnPct: sum(rows.filter((r) => r.kind === "burn")),
    lpAccounts: rows.filter((r) => r.kind !== "wallet").length,
  };

  // 4) Deployer / creator trail (capped lookback)
  let deployerStatus = dev ? "known" : "unknown";
  let creationTime: number | null = launch?.created_at ?? null;
  if (!dev) {
    try {
      let before: string | undefined; const all: any[] = []; let complete = false;
      for (let p = 0; p < MAX_DEPLOYER_PAGES; p++) {
        const o: any = { limit: 1000 }; if (before) o.before = before;
        const page = await rpc.call<any[]>("getSignaturesForAddress", [mint, o]);
        all.push(...page);
        if (page.length < 1000) { complete = true; break; }
        before = page[page.length - 1].signature;
      }
      if (!complete) { deployerStatus = "established / high-tx history"; notes.push("mint has >" + MAX_DEPLOYER_PAGES * 1000 + " signatures; deployer not traced (RPC lookback capped)"); }
      else if (all.length) {
        const oldest = [...all].reverse().find((s) => !s.err) || all[all.length - 1];
        const tx = await rpc.call<any>("getTransaction", [oldest.signature, TX_OPTS]);
        if (tx) {
          dev = tx.transaction.message.accountKeys.map(keyOf)[0] || null;
          devSource = "oldest mint transaction signer";
          creationTime = tx.blockTime ? tx.blockTime * 1000 : null;
          deployerStatus = dev ? "resolved" : "unknown";
        }
      }
    } catch (e: any) { throttled.push("deployer lookup: " + e.message); }
  }
  // Update authority as creator hint when genesis can't be reached: only if it's a plain wallet (not a program/PDA).
  let creatorHint: string | null = null;
  if (ua && uaInfo && uaInfo.owner === "11111111111111111111111111111111" && !uaInfo.executable) creatorHint = ua;
  const jupDev: string | null = typeof (dex as any).dev === "string" && (dex as any).dev.length >= 32 ? (dex as any).dev : null;
  if (!dev && jupDev) { dev = jupDev; devSource = "Jupiter dev wallet"; deployerStatus = "resolved (Jupiter)"; }
  if (!dev && creatorHint) { dev = creatorHint; devSource = "metadata update authority"; deployerStatus = "metadata authority"; }

  // Optional cheap funder: only when the deployer's own history is short (<= 1 page), max 3 tx reads.
  let devFunder: string | null = null; let funderLabel: string | null = null;
  if (dev && !isIgnored(dev) && (deployerStatus === "resolved" || deployerStatus === "known" || deployerStatus === "resolved (Jupiter)")) {
    try {
      const sigs = await rpc.call<any[]>("getSignaturesForAddress", [dev, { limit: 1000 }]);
      if (sigs.length < 1000) {
        for (const s of sigs.filter((x) => !x.err).reverse().slice(0, 3)) {
          const tx = await rpc.call<any>("getTransaction", [s.signature, TX_OPTS]);
          if (!tx) continue;
          const keys = tx.transaction.message.accountKeys.map(keyOf);
          const idx = keys.indexOf(dev);
          if (idx < 0 || (tx.meta.postBalances[idx] - tx.meta.preBalances[idx]) <= 500_000) continue;
          let best: { k: string; d: number } | null = null;
          for (let i = 0; i < keys.length; i++) { if (i === idx) continue; const d = tx.meta.preBalances[i] - tx.meta.postBalances[i]; if (d > 0 && (!best || d > best.d)) best = { k: keys[i], d }; }
          if (best) { devFunder = best.k; funderLabel = IGNORE_WALLETS[best.k] || null; }
          break;
        }
      }
    } catch (e: any) { notes.push("funder trace skipped: " + String(e?.message || e).slice(0, 60)); }
  }

  let flaggedDev: any = dev ? await getFlaggedDev(db, dev) : null;
  if (flaggedDev && !pj<string[]>(flaggedDev.offense_mints_json, []).some((m) => m !== mint)) flaggedDev = null;
  let flaggedFunder: any = devFunder && !isIgnored(devFunder) ? await getFlaggedFunder(db, devFunder) : null;
  if (flaggedFunder && !pj<string[]>(flaggedFunder.offense_mints_json, []).some((m) => m !== mint)) flaggedFunder = null;

  // ---------- scoring ----------
  const extensions: { name: string; detail?: string }[] = [];
  if (mintAuthority) flags.push({ code: "mint_authority", weight: 30, text: "Mint authority active (" + short(mintAuthority) + "): supply can be inflated at will" });
  if (freezeAuthority) flags.push({ code: "freeze_authority", weight: 35, text: "Freeze authority active (" + short(freezeAuthority) + "): holder wallets can be frozen (honeypot lever)" });

  let feeBps: number | null = null;
  if (isT22) {
    const pd = extOf("permanentDelegate");
    if (pd?.delegate) { flags.push({ code: "permanent_delegate", weight: 60, text: "Permanent delegate " + short(pd.delegate) + ": can move or burn tokens from ANY holder wallet" }); extensions.push({ name: "permanentDelegate", detail: pd.delegate }); }
    const tf = extOf("transferFeeConfig");
    if (tf) {
      feeBps = Math.max(Number(tf?.newerTransferFee?.transferFeeBasisPoints ?? 0), Number(tf?.olderTransferFee?.transferFeeBasisPoints ?? 0));
      extensions.push({ name: "transferFeeConfig", detail: feeBps + " bps" });
      if (feeBps >= 500) flags.push({ code: "transfer_fee", weight: feeBps >= 1000 ? 45 : 35, text: "High Token-2022 transfer fee: " + (feeBps / 100).toFixed(2) + "% skimmed on every transfer" });
      else if (feeBps > 0) flags.push({ code: "transfer_fee", weight: 25, text: "Token-2022 transfer fee: " + (feeBps / 100).toFixed(2) + "% on every transfer" });
    }
    const das = extOf("defaultAccountState");
    if (das) {
      extensions.push({ name: "defaultAccountState", detail: String(das.accountState) });
      if (String(das.accountState).toLowerCase() === "frozen") flags.push({ code: "default_frozen", weight: 50, text: "Default account state is FROZEN: new buyer accounts can't transfer until the dev thaws them (honeypot)" });
    }
    const th = extOf("transferHook");
    if (th?.programId) { flags.push({ code: "transfer_hook", weight: 20, text: "Transfer hook " + short(th.programId) + ": custom program logic runs on every transfer and can block sells" }); extensions.push({ name: "transferHook", detail: th.programId }); }
    const nt = exts.find((e) => e?.extension === "nonTransferable");
    if (nt) { flags.push({ code: "non_transferable", weight: 50, text: "Non-transferable token: holders cannot sell or move it" }); extensions.push({ name: "nonTransferable" }); }
    for (const e of exts) if (!extensions.some((x) => x.name === e.extension) && !["metadataPointer", "tokenMetadata"].includes(e.extension)) extensions.push({ name: e.extension });
  }

  if (flaggedDev) flags.push({ code: "repeat_dev", weight: 45, text: "REPEAT OFFENDER deployer " + short(dev) + " on the Dirty Dev watchlist (" + flaggedDev.offense_count + " bust" + (flaggedDev.offense_count > 1 ? "s" : "") + ")" });
  if (flaggedFunder) flags.push({ code: "known_funder", weight: 40, text: "Deployer funded by watchlisted repeat funder " + short(devFunder) });

  if (largest.length) {
    const c = holders.top10NonLpPct, t1 = holders.top1NonLpPct;
    const lpNote = holders.lpAccounts ? " (excludes " + holders.lpAccounts + " LP/pool/burn account" + (holders.lpAccounts > 1 ? "s" : "") + ")" : "";
    if (c >= 0.8 || t1 >= 0.5) flags.push({ code: "concentration", weight: 35, text: "Extreme holder concentration: top non-LP wallets hold " + pct(c) + " of supply, largest " + pct(t1) + lpNote });
    else if (c >= 0.6 || t1 >= 0.3) flags.push({ code: "concentration", weight: 25, text: "High holder concentration: top non-LP wallets hold " + pct(c) + " of supply, largest " + pct(t1) + lpNote });
    else if (c >= 0.4) flags.push({ code: "concentration", weight: 15, text: "Elevated holder concentration: top non-LP wallets hold " + pct(c) + " of supply" + lpNote });
  }

  const liq = dex.found ? (dex.totalLiquidityUsd ?? dex.liquidityUsd ?? null) : null;
  const pairAgeMs = dex.found && dex.pairCreatedAt ? Date.now() - Number(dex.pairCreatedAt) : null;
  if (liq != null && liq < 2000) flags.push({ code: "low_liquidity", weight: 10, text: "Tiny liquidity: " + usd(liq) + " in pools (easy to drain / high slippage)" });
  else if (liq != null && liq < 10000) flags.push({ code: "low_liquidity", weight: 5, text: "Thin liquidity: " + usd(liq) + " in pools" });

  // ---------- positive / informational signals ----------
  if (!mintAuthority && !freezeAuthority) positives.push({ code: "ok_authorities", weight: 0, text: "Mint & freeze authorities revoked" });
  else {
    if (!mintAuthority) positives.push({ code: "ok_mint_authority", weight: 0, text: "Mint authority revoked (supply fixed)" });
    if (!freezeAuthority) positives.push({ code: "ok_freeze_authority", weight: 0, text: "Freeze authority revoked" });
  }
  if (!isT22) positives.push({ code: "ok_standard", weight: 0, text: "SPL Token (no Token-2022 trap extensions)" });
  else if (!extensions.some((e) => ["permanentDelegate", "transferHook", "nonTransferable", "defaultAccountState"].includes(e.name)) && !(feeBps && feeBps > 0))
    positives.push({ code: "ok_standard", weight: 0, text: "Token-2022 with no trap extensions" + (t22meta ? " (on-chain metadata)" : "") });
  if (largest.length) {
    const lpNote = holders.lpAccounts ? ", " + pct(holders.lpPct + holders.burnPct) + " in LP/pool/burn accounts" : "";
    if (holders.top10NonLpPct < 0.4) positives.push({ code: "ok_distribution", weight: 0, text: "Healthy distribution: top-10 non-LP holders own " + pct(holders.top10NonLpPct) + lpNote });
    else positives.push({ code: "info_distribution", weight: 0, text: "Holders: top-1 " + pct(holders.top1Pct) + " · top-5 " + pct(holders.top5Pct) + " · top-10 " + pct(holders.top10Pct) + " of supply" + lpNote });
    if (rows[0]?.kind === "lp") positives.push({ code: "ok_top_lp", weight: 0, text: "Largest holder is the " + rows[0].label + " (" + pct(rows[0].pct) + "), not a wallet" });
  }
  if (dex.found) {
    const bits = [(dex.source || "DexScreener") + ": " + (dex.dex || "DEX")];
    if (liq != null) bits.push(usd(liq) + " liq");
    if (dex.marketCap) bits.push(usd(Number(dex.marketCap)) + " mcap");
    if (pairAgeMs != null) bits.push("pair age " + ageText(pairAgeMs));
    positives.push({ code: liq != null && liq >= 10000 ? "ok_market" : "info_market", weight: 0, text: bits.join(" · ") });
    if (pairAgeMs != null && pairAgeMs < 3600_000) notes.push("Brand-new pool (< 1h old)");
  } else positives.push({ code: "info_market", weight: 0, text: dx.ok ? "DexScreener: no trading pairs found" : "DexScreener: unavailable right now" });
  if (dev && !flaggedDev) positives.push({ code: "ok_deployer", weight: 0, text: "Deployer " + short(dev) + " (" + devSource + ") not on the Dirty Dev watchlist" });
  else if (!dev && deployerStatus.startsWith("established")) positives.push({ code: "info_deployer", weight: 0, text: "Deployer: established / high-tx history (genesis beyond capped lookback)" });
  if (isPumpfun) notes.push("pump.fun launch whose block-0 history was too deep to page; showing the universal mint scan instead");

  const trapScore = Math.min(100, flags.reduce((s, f) => s + f.weight, 0));
  const hard = new Set(["permanent_delegate", "default_frozen", "non_transferable", "repeat_dev", "known_funder"]);
  const alert = trapScore >= 50 || flags.some((f) => hard.has(f.code));
  const name: string | null = (launch?.name ?? t22meta?.name ?? meta?.name ?? dex.name ?? null) || null;
  const symbol: string | null = (launch?.symbol ?? t22meta?.symbol ?? meta?.symbol ?? dex.symbol ?? null) || null;
  const venue: string | null = isPumpfun ? (dex.dexId && dex.dexId !== "pumpfun" ? "pump.fun → " + dex.dex : "pump.fun") : (dex.dex ?? null);

  const result: UniversalResult = {
    mint, trigger, mode: "universal", name: name ? String(name).trim() : null, symbol: symbol ? String(symbol).trim() : null, dev,
    flags, positives, trapScore, alert, throttled, notes,
    rpcCalls: stats.calls, rpcRetries429: stats.retries429, cu: cuOf(stats), latencyMs: 0, formatted: "",
    isPumpfun, tokenStandard, venue,
    universal: {
      tokenStandard, program, decimals, supply, mintAuthority, freezeAuthority, extensions, transferFeeBps: feeBps,
      updateAuthority: ua, holders, dex, deployer: { wallet: dev, source: devSource, status: deployerStatus, funder: devFunder, funderLabel, flaggedDev: !!flaggedDev, flaggedFunder: !!flaggedFunder },
      creationTime, venue,
    },
  };
  result.formatted = ["🪤 TrapWire | $" + (result.symbol || "?") + " (" + (result.name || "?") + ") — UNIVERSAL SCAN", "CA: " + mint, "Trap score: " + trapScore + "/100",
    ...flags.slice(0, 4).map((f) => "• " + f.text)].join("\n");
  result.latencyMs = Date.now() - t0;

  await insertScan(db, { mint, trigger_type: trigger, latency_ms: result.latencyMs, rpc_calls: stats.calls, cu: result.cu, throttled, trap_score: trapScore, alerted: alert,
    result: { mode: "universal", flags, positives, dev, symbol: result.symbol, name: result.name, isPumpfun, tokenStandard, venue,
      funders: { traced: dev ? [{ wallet: dev, funder: devFunder, cexOrSystem: devFunder ? isIgnored(devFunder) : null, label: funderLabel }] : [] },
      universal: result.universal, notes, throttled } });
  return result;
}
