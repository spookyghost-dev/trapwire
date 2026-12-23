// TrapWire by Spookyghost — live on-chain deep scan for Workers: block-0 bundle, 1-hop funders, dev history/dump, clones.
// Read-only: only JSON-RPC reads and public metadata fetches. Never signs or sends transactions.
import { RpcClient, newStats, cuOf, type RpcStats } from "./rpc";
import {
  getLaunch, upsertLaunchStub, updateLaunch, findClones, getFlaggedDev, getFlaggedFunder,
  flagDev, flagFunder, priorLaunchesByDev, insertScan, insertAlert, isIgnored, first, run, IGNORE_WALLETS, pj,
} from "./db";
import { pumpBondingCurve } from "./pda";

const WSOL = "So11111111111111111111111111111111111111112";
const MEANINGFUL_BUY_TOKENS = 1_000_000; // 0.1% of 1B
const MIN_BUY_TOKENS = 1000;
const MAX_SIG_PAGES = 6;
const MAX_CURVE_PAGES = 40; // busy pump.fun curves can exceed 19k signatures (e.g. 9MX6…pump had 19,317)
const MAX_EARLY_TX = 30;
const FUNDER_BUYERS = 4;
const TX_OPTS = { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 };
const GATEWAYS = ["https://4everland.io/ipfs/", "https://gateway.pinata.cloud/ipfs/"];

export interface ScanResult {
  mint: string; trigger: string; name: string | null; symbol: string | null; dev: string | null;
  creationSlot: number | null; creationTime: number | null;
  bundle: any; holders: any; funders: any; devHistory: any; clones: any; repeat: any;
  flags: { code: string; text: string; weight: number }[];
  trapScore: number; alert: boolean; throttled: string[]; notes: string[];
  rpcCalls: Record<string, number>; rpcRetries429: number; cu: number; latencyMs: number; formatted: string;
}

const short = (w: string | null | undefined) => (w ? w.slice(0, 4) + "…" + w.slice(-4) : "?");
const pct = (x: number) => (x * 100).toFixed(1) + "%";
const keyOf = (k: any): string => (typeof k === "string" ? k : k.pubkey);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tokenDeltas(tx: any, mint: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const b of tx.meta?.preTokenBalances || []) if (b.mint === mint) m.set(b.owner, (m.get(b.owner) || 0) - Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0));
  for (const b of tx.meta?.postTokenBalances || []) if (b.mint === mint) m.set(b.owner, (m.get(b.owner) || 0) + Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0));
  return m;
}
const isPumpCreate = (tx: any): boolean => ((tx?.meta?.logMessages || []) as string[]).some((l) => /Instruction: Create(V2)?$/.test(l));

async function mintSignatures(rpc: RpcClient, mint: string, notes: string[]) {
  let before: string | undefined;
  const all: any[] = [];
  let complete = false;
  for (let p = 0; p < MAX_SIG_PAGES; p++) {
    const opts: any = { limit: 1000 };
    if (before) opts.before = before;
    const page = await rpc.call<any[]>("getSignaturesForAddress", [mint, opts]);
    all.push(...page);
    if (page.length < 1000) { complete = true; break; }
    before = page[page.length - 1].signature;
  }
  if (!complete) notes.push("mint has >" + MAX_SIG_PAGES * 1000 + " signatures; earliest signature may not be the creation tx");
  all.reverse();
  return { sigs: all, complete };
}

async function oldestSignatures(rpc: RpcClient, addr: string, maxPages: number) {
  let before: string | undefined;
  const all: any[] = [];
  let pages = 0;
  for (let p = 0; p < maxPages; p++) {
    const opts: any = { limit: 1000 };
    if (before) opts.before = before;
    const page = await rpc.call<any[]>("getSignaturesForAddress", [addr, opts]);
    pages++;
    all.push(...page);
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  const complete = all.length === 0 || all.length % 1000 !== 0 || pages < maxPages;
  all.reverse();
  return { sigs: all, pages, complete };
}

async function findCreation(db: D1Database, rpc: RpcClient, mint: string, notes: string[], throttled: string[]) {
  const row = await getLaunch(db, mint);
  if (row?.create_sig) {
    const tx = await rpc.call<any>("getTransaction", [row.create_sig, TX_OPTS]);
    if (tx) return { tx, sig: row.create_sig };
  }
  try {
    const curve = await pumpBondingCurve(mint);
    let cs = await oldestSignatures(rpc, curve, MAX_CURVE_PAGES);
    for (let i = 0; i < 2 && !cs.sigs.length; i++) {
      await sleep(2000);
      cs = await oldestSignatures(rpc, curve, MAX_CURVE_PAGES);
    }
    if (cs.sigs.length) {
      const oldest = cs.sigs[0];
      const tx = await rpc.call<any>("getTransaction", [oldest.signature, TX_OPTS]);
      if (tx && isPumpCreate(tx)) { notes.push("creation located via bonding-curve history (" + cs.pages + " page" + (cs.pages > 1 ? "s" : "") + ")"); return { tx, sig: oldest.signature }; }
      if (!cs.complete) {
        // The curve belongs to the pump.fun program, so this IS a pump.fun launch; we just couldn't page back to its Create tx.
        notes.push("bonding-curve history exceeded page cap; oldest curve signature is not the creation tx");
        throw new Error("creation tx unavailable for " + mint + " (high-volume pump.fun bonding curve exceeded history page cap)");
      }
    }
  } catch (e: any) { throttled.push("bonding-curve lookup: " + e.message); }
  const { sigs } = await mintSignatures(rpc, mint, notes);
  if (!sigs.length) throw new Error("no signatures for mint");
  for (const s of sigs.slice(0, 3)) {
    const tx = await rpc.call<any>("getTransaction", [s.signature, TX_OPTS]);
    if (tx && isPumpCreate(tx)) return { tx, sig: s.signature };
  }
  const tx = await rpc.call<any>("getTransaction", [sigs[0].signature, TX_OPTS]);
  notes.push("creation tx not positively identified as pump Create; using earliest signature");
  return { tx, sig: sigs[0].signature };
}

async function block0(rpc: RpcClient, mint: string, creationTx: any, creationSig: string, dev: string, notes: string[], throttled: string[]) {
  let pdaCurve: string | null = null;
  try { pdaCurve = await pumpBondingCurve(mint); } catch { pdaCurve = null; }
  const slot0: number = creationTx.slot;
  const supply = 1_000_000_000;
  const early: { slot: number; sig: string; signer: string; ok: boolean; deltas: Map<string, number>; migrate: boolean }[] = [];
  const ingest = (tx: any, slot: number, sig: string) => {
    const keys = tx.transaction.message.accountKeys.map(keyOf);
    const signer = keys[0];
    const migrate = (tx.meta?.logMessages || []).some((l: string) => /Instruction: Migrate/.test(l));
    early.push({ slot, sig, signer, ok: !tx.meta?.err, deltas: tokenDeltas(tx, mint), migrate });
  };

  let usedBlocks = true;
  const blocks: any[] = [];
  for (const s of [slot0, slot0 + 1]) {
    try {
      const b = await rpc.call<any>("getBlock", [s, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, transactionDetails: "full", rewards: false }]);
      blocks.push({ slot: s, b });
    } catch (e: any) {
      usedBlocks = false;
      throttled.push("getBlock(" + s + "): " + e.message);
      break;
    }
  }
  if (usedBlocks) {
    for (const { slot, b } of blocks) {
      for (const tx of b?.transactions || []) {
        const touches = [...(tx.meta?.preTokenBalances || []), ...(tx.meta?.postTokenBalances || [])].some((x: any) => x.mint === mint);
        if (!touches) continue;
        ingest(tx, slot, tx.transaction.signatures[0]);
      }
    }
  } else {
    notes.push("getBlock unavailable; fell back to per-signature getTransaction for launch slots");
    const { sigs } = await mintSignatures(rpc, mint, notes);
    const window = sigs.filter((s) => s.slot >= slot0 && s.slot <= slot0 + 1);
    if (window.length > MAX_EARLY_TX) throttled.push("early-tx cap " + MAX_EARLY_TX + " hit");
    for (const s of window.slice(0, MAX_EARLY_TX)) {
      try {
        const tx = s.signature === creationSig ? creationTx : await rpc.call<any>("getTransaction", [s.signature, TX_OPTS]);
        if (tx) ingest(tx, s.slot, s.signature);
      } catch (e: any) { throttled.push("getTransaction " + s.signature.slice(0, 8) + ": " + e.message); }
    }
  }

  const curveCandidates = new Map<string, number>();
  for (const e of early) for (const [owner, d] of e.deltas) if (d < 0) curveCandidates.set(owner, (curveCandidates.get(owner) || 0) - d);
  const curve = pdaCurve || [...curveCandidates.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;

  const pools = new Set<string>();
  for (const e of early) if (e.ok && e.migrate) for (const [owner, d] of e.deltas) if (d > 0) pools.add(owner);

  const bought = new Map<string, { tokens: number; slot0: number; slot1: number; txs: number }>();
  let failedTxs = 0;
  let dustCredits = 0;
  for (const e of early) {
    if (!e.ok) { failedTxs++; continue; }
    for (const [owner, d] of e.deltas) {
      if (d <= 0 || owner === curve || pools.has(owner)) continue;
      if (e.migrate) continue;
      if (d < MIN_BUY_TOKENS) { dustCredits++; continue; }
      const r = bought.get(owner) || { tokens: 0, slot0: 0, slot1: 0, txs: 0 };
      r.tokens += d; r.txs++;
      if (e.slot === slot0) r.slot0 += d; else r.slot1 += d;
      bought.set(owner, r);
    }
  }
  const buyers = [...bought.entries()].map(([wallet, r]) => ({ wallet, ...r, pct: r.tokens / supply, isDev: wallet === dev }))
    .sort((a, b) => b.tokens - a.tokens);
  const nonDev = buyers.filter((b) => !b.isDev);
  const devBuy = buyers.find((b) => b.isDev);
  const totalTokens = buyers.reduce((s, b) => s + b.tokens, 0);
  const nonDevTokens = nonDev.reduce((s, b) => s + b.tokens, 0);
  const sizeCounts = new Map<number, number>();
  for (const s of nonDev.map((b) => Math.round(b.tokens))) sizeCounts.set(s, (sizeCounts.get(s) || 0) + 1);
  const identicalGroups = [...sizeCounts.values()].filter((c) => c >= 3).length;

  return {
    creationSlot: slot0,
    method: usedBlocks ? "getBlock" : "getTransaction-fallback",
    curve,
    pools: [...pools],
    migratedInLaunchWindow: pools.size > 0,
    earlyTxCount: early.length,
    failedTxs,
    dustCredits,
    buyers,
    uniqueBuyers: buyers.length,
    nonDevBuyers: nonDev.length,
    devBoughtTokens: devBuy?.tokens || 0,
    devBoughtPct: (devBuy?.tokens || 0) / supply,
    launchWindowPct: totalTokens / supply,
    nonDevPct: nonDevTokens / supply,
    identicalSizeGroups: identicalGroups,
  } as any;
}

async function poolOwnersOf(rpc: RpcClient, owners: string[], pools: string[], throttled: string[]) {
  const poolOwners = new Set<string>(pools);
  if (owners.length) {
    try {
      const oi = await rpc.call<any>("getMultipleAccounts", [owners, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
      owners.forEach((o, i) => { const prog = oi?.value?.[i]?.owner; if (prog && prog !== "11111111111111111111111111111111") poolOwners.add(o); });
    } catch (e: any) { throttled.push("holder owner check: " + e.message); }
  }
  return poolOwners;
}

async function holders(rpc: RpcClient, mint: string, dev: string | null, curve: string | null, throttled: string[], pools: string[] = []) {
  const supply = 1_000_000_000;
  try {
    const la = await rpc.call<any>("getTokenLargestAccounts", [mint]);
    const top = (la?.value || []).slice(0, 10);
    if (!top.length) return null;
    const infos = await rpc.call<any>("getMultipleAccounts", [top.map((t: any) => t.address), { encoding: "jsonParsed" }]);
    const rows = top.map((t: any, i: number) => {
      const owner = infos?.value?.[i]?.data?.parsed?.info?.owner || null;
      const amount = Number(t.uiAmountString ?? t.uiAmount ?? 0);
      return { account: t.address, owner, amount, pct: amount / supply };
    });
    const devRow = dev ? rows.find((r: any) => r.owner === dev) : undefined;
    const owners = [...new Set(rows.map((r: any) => r.owner).filter(Boolean))] as string[];
    const poolOwners = await poolOwnersOf(rpc, owners, pools, throttled);
    const nonCurve = rows.filter((r: any) => r.owner !== curve && !poolOwners.has(r.owner as string));
    return { top: rows, excludedPoolOwners: [...poolOwners], devInTop: !!devRow, devTopPct: devRow?.pct ?? 0,
      top1NonCurvePct: nonCurve[0]?.pct ?? 0, top10NonCurvePct: nonCurve.reduce((s: number, r: any) => s + r.pct, 0) };
  } catch (e: any) {
    try {
      let accts: any[] = [];
      for (const prog of ["TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"]) {
        const r = await rpc.call<any[]>("getProgramAccounts", [prog, { encoding: "jsonParsed", filters: [{ memcmp: { offset: 0, bytes: mint } }] }]);
        if (r?.length) { accts = r; break; }
      }
      if (!accts.length) { throttled.push("holders: " + e.message); return null; }
      const rows = accts.map((a: any) => {
        const info = a.account?.data?.parsed?.info;
        const amount = Number(info?.tokenAmount?.uiAmountString ?? 0);
        return { account: a.pubkey, owner: info?.owner ?? null, amount, pct: amount / supply };
      }).sort((a, b) => b.amount - a.amount).slice(0, 10);
      const devRow = dev ? rows.find((r) => r.owner === dev) : undefined;
      const owners = [...new Set(rows.map((r) => r.owner).filter(Boolean))] as string[];
      const poolOwners = await poolOwnersOf(rpc, owners, pools, throttled);
      const nonCurve = rows.filter((r) => r.owner !== curve && !poolOwners.has(r.owner as string));
      return { source: "getProgramAccounts-fallback", top: rows, excludedPoolOwners: [...poolOwners], devInTop: !!devRow, devTopPct: devRow?.pct ?? 0,
        top1NonCurvePct: nonCurve[0]?.pct ?? 0, top10NonCurvePct: nonCurve.reduce((s, r) => s + r.pct, 0) };
    } catch (e2: any) {
      throttled.push("holders: " + e.message + "; fallback " + e2.message);
      return null;
    }
  }
}

/** Earliest inbound SOL transfer to a wallet (1-hop funder). */
async function traceFunder(rpc: RpcClient, wallet: string, throttled: string[], maxPages = 3): Promise<any> {
  try {
    let before: string | undefined;
    const all: any[] = [];
    let complete = false;
    for (let p = 0; p < maxPages; p++) {
      const opts: any = { limit: 1000 };
      if (before) opts.before = before;
      const page = await rpc.call<any[]>("getSignaturesForAddress", [wallet, opts]);
      all.push(...page);
      if (page.length < 1000) { complete = true; break; }
      before = page[page.length - 1].signature;
    }
    const ok = all.filter((s) => !s.err).reverse();
    for (const s of ok.slice(0, 12)) {
      const tx = await rpc.call<any>("getTransaction", [s.signature, TX_OPTS]);
      if (!tx) continue;
      const keys = tx.transaction.message.accountKeys.map(keyOf);
      const idx = keys.indexOf(wallet);
      if (idx < 0) continue;
      const delta = (tx.meta.postBalances[idx] - tx.meta.preBalances[idx]) / 1e9;
      if (delta <= 0.0005) continue;
      let best: { k: string; d: number } | null = null;
      for (let i = 0; i < keys.length; i++) {
        if (i === idx) continue;
        const d = (tx.meta.preBalances[i] - tx.meta.postBalances[i]) / 1e9;
        if (d > 0 && (!best || d > best.d)) best = { k: keys[i], d };
      }
      if (!best) continue;
      return { wallet, funder: best.k, amountSol: delta, sig: s.signature, time: tx.blockTime, slot: tx.slot,
        funderIsCexOrSystem: isIgnored(best.k), funderLabel: IGNORE_WALLETS[best.k] || null,
        historyComplete: complete, walletSigCount: all.length, recentSigs: all };
    }
    return { wallet, funder: null, historyComplete: complete, walletSigCount: all.length, recentSigs: all };
  } catch (e: any) {
    throttled.push("funder " + short(wallet) + ": " + e.message);
    return { wallet, funder: null, error: e.message, recentSigs: [] as any[] };
  }
}

async function devTokenBalance(rpc: RpcClient, dev: string, mint: string, throttled: string[]) {
  try {
    const r = await rpc.call<any>("getTokenAccountsByOwner", [dev, { mint }, { encoding: "jsonParsed" }]);
    let amt = 0;
    for (const a of r?.value || []) amt += Number(a.account?.data?.parsed?.info?.tokenAmount?.uiAmountString ?? 0);
    return { balance: amt, accounts: (r?.value || []).length };
  } catch (e: any) {
    throttled.push("dev balance: " + e.message);
    return null;
  }
}

async function devPriorCreates(rpc: RpcClient, dev: string, funderInfo: any, currentMint: string, throttled: string[]) {
  const sigs: any[] = funderInfo?.recentSigs || [];
  if (!sigs.length) return null;
  const oldestFirst = [...sigs].reverse().filter((s) => !s.err);
  const created = new Set<string>();
  let checked = 0;
  for (const s of oldestFirst.slice(0, 8)) {
    try {
      const tx = await rpc.call<any>("getTransaction", [s.signature, TX_OPTS]);
      checked++;
      if (!tx || !isPumpCreate(tx)) continue;
      const keys = tx.transaction.message.accountKeys.map(keyOf);
      if (keys[0] !== dev) continue;
      for (const b of tx.meta?.postTokenBalances || []) if (b.mint && b.mint !== currentMint && b.mint !== WSOL && !isIgnored(b.mint)) created.add(b.mint);
    } catch (e: any) { throttled.push("dev history tx: " + e.message); break; }
  }
  return { checkedOldestTxs: checked, priorMintsFound: [...created], walletSigCount: sigs.length, historyComplete: funderInfo?.historyComplete ?? null };
}

function ipfsCid(uri: string | null | undefined): string | null {
  if (!uri) return null;
  const m = uri.match(/\/ipfs\/([A-Za-z0-9]+)/) || uri.match(/^ipfs:\/\/([A-Za-z0-9]+)/);
  return m ? m[1] : null;
}
async function fetchWithTimeout(url: string, ms: number): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(ms), headers: { "user-agent": "TrapWire/0.1 (Spookyghost)" }, redirect: "follow" });
}
async function fetchMetadata(uri: string | null | undefined, timeoutMs = 5000): Promise<any | null> {
  if (!uri) return null;
  const cid = ipfsCid(uri);
  const urls = cid ? [...GATEWAYS.map((g) => g + cid), uri] : [uri];
  for (const u of urls) {
    if (!/^https?:\/\//i.test(u)) continue;
    try {
      const r = await fetchWithTimeout(u, timeoutMs);
      if (!r.ok) continue;
      const txt = await r.text();
      try { return JSON.parse(txt); } catch { continue; }
    } catch { /* try next */ }
  }
  return null;
}
async function hashImage(imageUrl: string | null | undefined, timeoutMs = 5000): Promise<string | null> {
  if (!imageUrl) return null;
  const cid = ipfsCid(imageUrl);
  const urls = cid ? [...GATEWAYS.map((g) => g + cid), imageUrl] : [imageUrl];
  for (const u of urls) {
    if (!/^https?:\/\//i.test(u)) continue;
    try {
      const r = await fetchWithTimeout(u, timeoutMs);
      if (!r.ok) continue;
      const buf = await r.arrayBuffer();
      if (buf.byteLength < 64 || buf.byteLength > 8_000_000) continue;
      const h = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
      return [...h].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
    } catch { /* next */ }
  }
  return null;
}
const normalizeImageUrl = (u: string | null | undefined): string | null => {
  if (!u) return null;
  const cid = ipfsCid(u);
  return cid ? "ipfs://" + cid : u.trim();
};

async function cloneCheck(db: D1Database, mint: string, symbol: string | null, name: string | null, uri: string | null, throttled: string[]) {
  const row = await getLaunch(db, mint);
  let imageUrl = row?.image_url || null;
  let imageHash = row?.image_hash || null;
  if (!imageUrl && uri) {
    const md = await fetchMetadata(uri);
    if (md?.image) imageUrl = normalizeImageUrl(String(md.image));
    else throttled.push("metadata fetch failed/timeout");
  }
  if (imageUrl && !imageHash) imageHash = await hashImage(imageUrl);
  if (row && (imageUrl || imageHash)) await updateLaunch(db, mint, { image_url: imageUrl, image_hash: imageHash });
  const matches = await findClones(db, mint, { symbol, name, imageHash, imageUrl });
  return { imageUrl, imageHash, matches };
}

export function formatCallout(r: ScanResult): string {
  const lines: string[] = [];
  const trig = r.trigger === "migration" ? "GRADUATED" : r.trigger === "mcap" ? "MOVING" : r.trigger === "repeat" ? "REPEAT DEV LAUNCH" : "SCAN";
  lines.push("🪤 TrapWire | $" + (r.symbol || "?") + " (" + (r.name || "?") + ") — " + trig);
  lines.push("CA: " + r.mint);
  lines.push("Trap score: " + r.trapScore + "/100");
  for (const f of r.flags.slice(0, 4)) lines.push("• " + f.text);
  const t0 = r.funders?.traced?.[0];
  lines.push("Dev: " + short(r.dev) + (r.devHistory?.devHolds != null ? " | holds " + pct(r.devHistory.devHolds / 1e9) : "") + (t0?.funder ? " | funded by " + short(t0.funder) + (t0.cexOrSystem ? " (" + (t0.label || "CEX/system") + ")" : "") : ""));
  if (r.throttled.length) lines.push("⚠ partial scan: " + r.throttled.length + " check(s) throttled");
  lines.push("https://pump.fun/coin/" + r.mint);
  return lines.join("\n");
}

export async function deepScan(db: D1Database, rpcUrl: string, mint: string, trigger: string, budgetMs = 55_000): Promise<ScanResult> {
  const t0 = Date.now();
  const stats: RpcStats = newStats();
  const rpc = new RpcClient(rpcUrl, stats, 160, t0 + budgetMs);
  const throttled: string[] = [];
  const notes: string[] = [];
  const flags: ScanResult["flags"] = [];

  const creation = await findCreation(db, rpc, mint, notes, throttled);
  const ctx = creation.tx;
  if (!ctx) throw new Error("creation tx unavailable for " + mint);
  if (!isPumpCreate(ctx)) throw new Error("not a pump.fun launch (creation tx has no pump Create instruction) — skipped");
  const creationKeys = ctx.transaction.message.accountKeys.map(keyOf);
  let row = await getLaunch(db, mint);

  let name = row?.name ?? null, symbol = row?.symbol ?? null, uri = row?.uri ?? null;
  let dev: string | null = row?.dev_wallet ?? null;
  try {
    const ai = await rpc.call<any>("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
    const ext = ai?.value?.data?.parsed?.info?.extensions?.find((e: any) => e.extension === "tokenMetadata")?.state;
    if (ext) { name = name || ext.name?.trim(); symbol = symbol || ext.symbol?.trim(); uri = uri || ext.uri?.trim(); }
  } catch (e: any) { throttled.push("mint accountInfo: " + e.message); }

  const bundle = await block0(rpc, mint, ctx, creation.sig, dev || creationKeys[0], notes, throttled);
  if (!dev) { dev = creationKeys[0]; notes.push("dev wallet taken from creation tx signer"); }
  await upsertLaunchStub(db, mint, { name, symbol, uri, dev_wallet: dev, slot: ctx.slot, create_sig: creation.sig, created_at: (ctx.blockTime || 0) * 1000 || Date.now() });
  row = await getLaunch(db, mint);

  for (const b of bundle.buyers) b.isDev = b.wallet === dev;
  const nonDev = bundle.buyers.filter((b: any) => !b.isDev);
  bundle.nonDevBuyers = nonDev.length;
  const devB = bundle.buyers.find((b: any) => b.isDev);
  bundle.devBoughtTokens = devB?.tokens || 0;
  bundle.devBoughtPct = (devB?.tokens || 0) / 1e9;

  const meaningful = nonDev.filter((b: any) => b.tokens >= MEANINGFUL_BUY_TOKENS);
  const nb = meaningful.length;
  const meaningfulPct = meaningful.reduce((s: number, b: any) => s + b.tokens, 0) / 1e9;
  bundle.meaningfulNonDevBuyers = nb;
  bundle.meaningfulNonDevPct = meaningfulPct;
  bundle.nonDevPct = meaningfulPct;

  const hold = await holders(rpc, mint, dev, bundle.curve, throttled, bundle.pools || []);

  const targets: string[] = [dev!, ...meaningful.slice(0, FUNDER_BUYERS).map((b: any) => b.wallet)];
  const funderInfos: any[] = [];
  for (const w of targets) funderInfos.push(await traceFunder(rpc, w, throttled, w === dev ? 3 : 2));
  const devFunderInfo = funderInfos[0];
  const groups = new Map<string, string[]>();
  for (const f of funderInfos) {
    if (!f.funder || f.funderIsCexOrSystem) continue;
    const arr = groups.get(f.funder) || [];
    arr.push(f.wallet);
    groups.set(f.funder, arr);
  }
  const directLinks: string[] = [];
  for (const f of funderInfos) if (f.funder && targets.includes(f.funder) && f.funder !== f.wallet) directLinks.push(f.funder + " -> " + f.wallet);
  const shared = [...groups.entries()].filter(([, ws]) => new Set(ws).size >= 2).map(([funder, ws]) => ({ funder, wallets: [...new Set(ws)] }));
  const flaggedFunderHits: any[] = [];
  for (const f of funderInfos) {
    if (!f.funder || f.funderIsCexOrSystem) continue;
    const record = await getFlaggedFunder(db, f.funder);
    if (record && pj<string[]>(record.offense_mints_json, []).some((mm) => mm !== mint)) flaggedFunderHits.push({ wallet: f.wallet, funder: f.funder, record });
  }

  const devBal = await devTokenBalance(rpc, dev!, mint, throttled);
  const devBought = bundle.devBoughtTokens;
  const devHolds = devBal?.balance ?? null;
  const dumped = devHolds !== null && devBought > 0 && devHolds < devBought * 0.1;
  const priorDb = await priorLaunchesByDev(db, dev!, mint);
  const priorChain = await devPriorCreates(rpc, dev!, devFunderInfo, mint, throttled);
  let flaggedDev: any = await getFlaggedDev(db, dev!);
  if (flaggedDev) {
    const priorMints: string[] = pj<string[]>(flaggedDev.offense_mints_json, []).filter((m) => m !== mint);
    if (!priorMints.length) flaggedDev = null;
    else flaggedDev = { ...flaggedDev, offense_count: priorMints.length };
  }

  const clones = await cloneCheck(db, mint, symbol, name, uri, throttled);

  if (nb >= 3 || bundle.nonDevPct >= 0.15) {
    const w = (nb >= 5 ? 35 : nb >= 3 ? 25 : 15) + (bundle.nonDevPct >= 0.3 ? 10 : 0);
    flags.push({ code: "bundle", weight: w, text: "Block-0 bundle: " + nb + " non-dev wallets bought " + pct(bundle.nonDevPct) + " in slot 0/+1" + (bundle.identicalSizeGroups ? " (identical buy sizes)" : "") });
  }
  if (bundle.devBoughtPct >= 0.15) flags.push({ code: "dev_buy", weight: 10, text: "Dev bought " + pct(bundle.devBoughtPct) + " at launch" });
  if (shared.length) flags.push({ code: "shared_funder", weight: 30, text: "Shared funder " + short(shared[0].funder) + " → " + shared[0].wallets.length + " launch-window wallets" });
  if (directLinks.length && !shared.length) flags.push({ code: "linked_wallets", weight: 20, text: "Launch wallets funded each other (" + directLinks.length + " link" + (directLinks.length > 1 ? "s" : "") + ")" });
  if (flaggedFunderHits.length) flags.push({ code: "known_funder", weight: 30, text: "REPEAT FUNDER " + short(flaggedFunderHits[0].funder) + " seen in prior busts" });
  if (flaggedDev) flags.push({ code: "repeat_dev", weight: 35, text: "REPEAT OFFENDER dev " + short(dev) + " (" + flaggedDev.offense_count + " prior bust" + (flaggedDev.offense_count > 1 ? "s" : "") + ", last $" + (flaggedDev.last_symbol || "?") + ")" });
  if (dumped) flags.push({ code: "dev_dumped", weight: 15, text: "Dev dumped: bought " + pct(bundle.devBoughtPct) + ", holds " + pct((devHolds || 0) / 1e9) + " now" });
  const priorCount = Math.max(priorDb.length, priorChain?.priorMintsFound.length || 0);
  if (priorCount >= 2 && !flaggedDev) flags.push({ code: "serial_dev", weight: 10, text: "Serial dev: " + priorCount + " prior launches seen" });
  const imgClones = clones.matches.filter((m: any) => m.match.includes("image"));
  const tickerClones = clones.matches.filter((m: any) => !m.match.includes("image"));
  if (imgClones.length) flags.push({ code: "clone_image", weight: 25, text: "Clone: same image as " + imgClones.length + " earlier launch" + (imgClones.length > 1 ? "es" : "") + " ($" + (imgClones[0].symbol || "?") + " " + short(imgClones[0].mint) + ")" });
  else if (tickerClones.length >= 2) flags.push({ code: "clone_ticker", weight: 12, text: "Copycat ticker/name: " + tickerClones.length + " earlier launches of $" + (symbol || "?") });
  if (hold && hold.top10NonCurvePct >= 0.5) flags.push({ code: "concentration", weight: 8, text: "Top holders (ex-curve) own " + pct(hold.top10NonCurvePct) });

  const trapScore = Math.min(100, flags.reduce((s, f) => s + f.weight, 0));
  const hardSignals = new Set(["bundle", "shared_funder", "linked_wallets", "known_funder", "repeat_dev", "dev_dumped", "clone_image"]);
  const alert = flags.some((f) => hardSignals.has(f.code));

  const result: ScanResult = {
    mint, trigger, name, symbol, dev,
    creationSlot: ctx.slot, creationTime: ctx.blockTime ?? null,
    bundle: { ...bundle, buyers: bundle.buyers.map((b: any) => ({ wallet: b.wallet, tokens: Math.round(b.tokens), pct: b.pct, isDev: b.isDev, slot0: Math.round(b.slot0), slot1: Math.round(b.slot1) })) },
    holders: hold,
    funders: { traced: funderInfos.map((f) => ({ wallet: f.wallet, funder: f.funder, amountSol: f.amountSol ?? null, cexOrSystem: f.funderIsCexOrSystem ?? null, label: f.funderLabel ?? null, error: f.error ?? null, historyComplete: f.historyComplete ?? null })), shared, directLinks, flaggedFunderHits: flaggedFunderHits.map((h) => ({ wallet: h.wallet, funder: h.funder })) },
    devHistory: { devBoughtTokens: devBought, devHolds, dumped, priorLaunchesInDb: priorDb.map((p: any) => ({ mint: p.mint, symbol: p.symbol })), priorChain, flaggedDev: flaggedDev ? { offense_count: flaggedDev.offense_count, last_symbol: flaggedDev.last_symbol } : null },
    clones, repeat: { flaggedDev: !!flaggedDev },
    flags, trapScore, alert, throttled, notes,
    rpcCalls: stats.calls, rpcRetries429: stats.retries429, cu: cuOf(stats), latencyMs: 0, formatted: "",
  };
  result.formatted = formatCallout(result);
  result.latencyMs = Date.now() - t0;

  if (alert) {
    await flagDev(db, dev!, mint, symbol, flags.map((f) => f.code));
    const fundersToFlag = new Set<string>();
    if (devFunderInfo?.funder && !devFunderInfo.funderIsCexOrSystem) fundersToFlag.add(devFunderInfo.funder);
    for (const s of shared) fundersToFlag.add(s.funder);
    for (const f of fundersToFlag) await flagFunder(db, f, dev!, mint);
    // Re-scans refresh an existing callout instead of duplicating it (keeps the Trap Callouts count honest).
    const prevAlert = await first<{ id: number }>(db, "SELECT id FROM alerts WHERE mint=? ORDER BY id DESC LIMIT 1", mint);
    if (prevAlert) {
      await run(db, "UPDATE alerts SET symbol=?, name=?, trigger_type=?, trap_score=?, flags_json=?, formatted_alert=?, created_at=? WHERE id=?",
        symbol, name, trigger, trapScore, JSON.stringify(flags), result.formatted, Date.now(), prevAlert.id);
    } else {
      await insertAlert(db, { mint, symbol, name, trigger_type: trigger, trap_score: trapScore, flags, formatted: result.formatted });
    }
  }
  await updateLaunch(db, mint, { scanned: 1 });
  // Persist the verdict fields plus funder trace so later D1 lookups can show the dev funder.
  await insertScan(db, { mint, trigger_type: trigger, latency_ms: result.latencyMs, rpc_calls: stats.calls, cu: result.cu, throttled, trap_score: trapScore, alerted: alert,
    result: { flags, bundle: { nonDevBuyers: nb, nonDevPct: bundle.nonDevPct, devBoughtPct: bundle.devBoughtPct,
      // Top slot-0/+1 non-dev buyers, kept so On-Chain Proof receipts can link them (0 extra RPC).
      buyers: nonDev.slice().sort((a: any, b: any) => b.tokens - a.tokens).slice(0, 8).map((b: any) => ({ wallet: b.wallet, pct: b.pct, isDev: false })) },
      createSig: creation.sig, creationSlot: ctx.slot, dev, funders: { traced: result.funders.traced } } });
  return result;
}
