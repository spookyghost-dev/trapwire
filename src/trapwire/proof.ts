// TrapWire by Spookyghost — On-Chain Proof receipts (0 RPC: built purely from D1 launches, scans, alerts, flagged_devs, flagged_funders).
import { all, first, pj, getLaunch, getLatestScan, getFlaggedDev, isIgnored } from "./db";

export const TW_BASE = "https://spookyghost.dev/trapwire/";
const solAcct = (a: string) => "https://solscan.io/account/" + a;
const solToken = (m: string) => "https://solscan.io/token/" + m;
const solTx = (s: string) => "https://solscan.io/tx/" + s;
const twUrl = (m: string) => TW_BASE + "?mint=" + m;
const short = (w: string | null | undefined) => (w ? w.slice(0, 4) + "…" + w.slice(-4) : "?");
const pctStr = (x: number | null | undefined) => (x == null ? "?" : (Number(x) * 100).toFixed(1) + "%");
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

export interface ProofMint {
  mint: string; symbol: string | null; trapScore: number | null; status: string | null;
  flagged: boolean; current: boolean; createTx: string | null;
  solscanUrl: string; trapwireUrl: string; createTxUrl: string | null;
}
export interface OnchainProof {
  mint: { address: string; solscanUrl: string; trapwireUrl: string };
  devWallet: { address: string; solscanUrl: string; offenseCount: number; flagged: boolean; flaggedMints: ProofMint[]; priorMints: ProofMint[]; otherLaunches: number } | null;
  devFunder: { address: string; solscanUrl: string; linkedDevCount: number; flagged: boolean; offenseCount: number } | null;
  createTx: { signature: string; slot: number | null; solscanUrl: string } | null;
  bundleWallets: { address: string; solscanUrl: string; sharePct: number | null; isDev: boolean; funder: string | null; funderSolscanUrl: string | null; source: "bundle" | "launch_window_traced" }[];
  bundle: { nonDevBuyers: number; nonDevPct: number; devBoughtPct: number } | null;
  signals: { code: string; label: string; text: string; weight?: number }[];
  plainSummary: string;
  source: "d1-cache";
  generatedAt: number;
}

const LABELS: Record<string, string> = {
  bundle: "Block-0 bundle", dev_dumped: "Dev dumped", serial_dev: "Serial dev", repeat_dev: "Repeat dev", concentration: "Concentration",
  clone_image: "Cloned image", clone_ticker: "Cloned ticker", clone: "Clone", dev_buy: "Big dev buy", known_funder: "Dirty funder",
  shared_funder: "Shared funder", linked_wallets: "Linked wallets", community_report: "Community report",
};

/** Latest trap score / alert state per mint (latest scan wins, else latest alert). */
async function scoresFor(db: D1Database, mints: string[]): Promise<Map<string, { score: number | null; alerted: boolean }>> {
  const out = new Map<string, { score: number | null; alerted: boolean }>();
  if (!mints.length) return out;
  const ph = mints.map(() => "?").join(",");
  const scans = await all(db, "SELECT s.mint, s.trap_score, s.alerted FROM scans s WHERE s.id = (SELECT MAX(id) FROM scans x WHERE x.mint = s.mint) AND s.mint IN (" + ph + ")", ...mints);
  for (const r of scans) out.set(r.mint, { score: r.trap_score ?? null, alerted: !!r.alerted });
  const alerts = await all(db, "SELECT a.mint, a.trap_score FROM alerts a WHERE a.id = (SELECT MAX(id) FROM alerts x WHERE x.mint = a.mint) AND a.mint IN (" + ph + ")", ...mints);
  for (const r of alerts) { const ex = out.get(r.mint); if (!ex) out.set(r.mint, { score: r.trap_score ?? null, alerted: true }); else ex.alerted = true; }
  return out;
}

export async function getOnchainProof(db: D1Database, v: any): Promise<OnchainProof> {
  const mint: string = v.mint;
  const [launch, scan, alert] = await Promise.all([
    getLaunch(db, mint),
    getLatestScan(db, mint),
    first(db, "SELECT * FROM alerts WHERE mint=? ORDER BY id DESC LIMIT 1", mint),
  ]);
  const scanRes: any = scan ? pj<any>(scan.result_json, {}) : {};
  const dev: string | null = v.devWallet ?? launch?.dev_wallet ?? scanRes.dev ?? null;
  const funder: string | null = v.devFunder ?? null;

  // ---- creation tx ----
  let createTx: OnchainProof["createTx"] = null;
  const sig: string | null = launch?.create_sig ?? scanRes.createSig ?? scanRes.creationSig ?? null;
  if (sig && BASE58.test(sig) && sig.length >= 64) createTx = { signature: sig, slot: launch?.slot ?? scanRes.creationSlot ?? null, solscanUrl: solTx(sig) };

  // ---- dev wallet + prior busted mints ----
  let devWallet: OnchainProof["devWallet"] = null;
  if (dev) {
    const fd = await getFlaggedDev(db, dev);
    const flaggedMints: string[] = fd ? pj<string[]>(fd.offense_mints_json, []) : [];
    const devLaunches = await all(db, "SELECT mint, symbol, create_sig, created_at FROM launches WHERE dev_wallet=? ORDER BY created_at ASC LIMIT 200", dev);
    const candidates = [...new Set([...flaggedMints, ...devLaunches.map((r) => r.mint), mint])];
    const scores = await scoresFor(db, candidates);
    const launchByMint = new Map(devLaunches.map((r) => [r.mint, r]));
    const busted = candidates.filter((m) => flaggedMints.includes(m) || scores.get(m)?.alerted);
    const missing = busted.filter((m) => !launchByMint.has(m));
    if (missing.length) {
      const rows = await all(db, "SELECT mint, symbol, create_sig FROM launches WHERE mint IN (" + missing.map(() => "?").join(",") + ")", ...missing);
      for (const r of rows) launchByMint.set(r.mint, r);
    }
    const flaggedMintsOut: ProofMint[] = busted.map((m) => {
      const l = launchByMint.get(m);
      const s = scores.get(m);
      const cs = l?.create_sig ?? null;
      const score = s?.score ?? null;
      return {
        mint: m, symbol: l?.symbol ?? null, trapScore: score,
        status: s?.alerted || flaggedMints.includes(m) ? "TRAP" : score == null ? null : score >= 50 ? "TRAP" : score >= 20 ? "CAUTION" : "CLEAN",
        flagged: flaggedMints.includes(m), current: m === mint, createTx: cs,
        solscanUrl: solToken(m), trapwireUrl: twUrl(m), createTxUrl: cs ? solTx(cs) : null,
      };
    });
    devWallet = {
      address: dev, solscanUrl: solAcct(dev),
      offenseCount: fd ? Number(fd.offense_count) || flaggedMints.length : busted.length,
      flagged: !!fd,
      flaggedMints: flaggedMintsOut,
      priorMints: flaggedMintsOut.filter((p) => !p.current),
      otherLaunches: devLaunches.filter((r) => r.mint !== mint).length,
    };
  }

  // ---- dev funder ----
  let devFunder: OnchainProof["devFunder"] = null;
  if (funder && !isIgnored(funder)) {
    const ff = await first(db, "SELECT * FROM flagged_funders WHERE wallet=?", funder);
    const linked = ff ? pj<string[]>(ff.linked_devs_json, []) : [];
    devFunder = { address: funder, solscanUrl: solAcct(funder), linkedDevCount: Math.max(linked.length, dev ? 1 : 0), flagged: !!ff, offenseCount: ff ? Number(ff.offense_count) || 0 : 0 };
  }

  // ---- bundle / launch-window wallets ----
  const bundleWallets: OnchainProof["bundleWallets"] = [];
  const stored: any[] = Array.isArray(scanRes?.bundle?.buyers) ? scanRes.bundle.buyers : Array.isArray(scanRes?.bundleWallets) ? scanRes.bundleWallets : [];
  if (stored.length) {
    for (const b of stored.filter((b: any) => b && b.wallet && !b.isDev).slice(0, 5)) {
      bundleWallets.push({ address: b.wallet, solscanUrl: solAcct(b.wallet), sharePct: b.pct ?? b.sharePct ?? null, isDev: false, funder: b.funder ?? null, funderSolscanUrl: b.funder ? solAcct(b.funder) : null, source: "bundle" });
    }
  } else {
    const traced: any[] = scanRes?.funders?.traced || [];
    for (const t of traced.filter((t: any) => t && t.wallet && t.wallet !== dev).slice(0, 5)) {
      bundleWallets.push({ address: t.wallet, solscanUrl: solAcct(t.wallet), sharePct: null, isDev: false, funder: t.funder && !t.cexOrSystem ? t.funder : null, funderSolscanUrl: t.funder && !t.cexOrSystem ? solAcct(t.funder) : null, source: "launch_window_traced" });
    }
  }
  const bundle = scanRes?.bundle && scanRes.bundle.nonDevBuyers != null
    ? { nonDevBuyers: Number(scanRes.bundle.nonDevBuyers) || 0, nonDevPct: Number(scanRes.bundle.nonDevPct) || 0, devBoughtPct: Number(scanRes.bundle.devBoughtPct) || 0 }
    : null;

  // ---- signals with concrete on-chain meaning ----
  const flags: any[] = Array.isArray(v.flags) ? v.flags : scan ? (scanRes.flags || []) : alert ? pj(alert.flags_json, []) : [];
  const signals = flags.map((f: any) => ({ code: String(f.code || ""), label: LABELS[f.code] || String(f.code || "signal").replace(/_/g, " "), text: String(f.text || f.code || ""), weight: f.weight }));

  return {
    mint: { address: mint, solscanUrl: solToken(mint), trapwireUrl: twUrl(mint) },
    devWallet, devFunder, createTx, bundleWallets, bundle, signals,
    plainSummary: plainSummary(v, { dev, devWallet, devFunder, bundle, flags, symbol: v.symbol ?? launch?.symbol ?? null }),
    source: "d1-cache", generatedAt: Date.now(),
  };
}

function plainSummary(v: any, c: { dev: string | null; devWallet: OnchainProof["devWallet"]; devFunder: OnchainProof["devFunder"]; bundle: OnchainProof["bundle"]; flags: any[]; symbol: string | null }): string {
  const who = (c.symbol ? "$" + String(c.symbol).replace(/^\$+/, "") : short(v.mint));
  if (!v.scanned && !c.flags.length) return who + " has not been deep-scanned by TrapWire yet, so there are no on-chain receipts to show.";
  const parts: string[] = [];
  const dw = c.devWallet;
  if (dw && c.dev) {
    const total = dw.flaggedMints.length;
    if (dw.flagged && total > 1) {
      let s = "Same deployer " + short(c.dev) + " launched " + total + " flagged tokens";
      if (c.devFunder) s += (c.devFunder.flagged ? " funded by repeat funder " : " funded by ") + short(c.devFunder.address);
      parts.push(s);
    } else if (c.devFunder?.flagged) {
      parts.push("Deployer " + short(c.dev) + " was funded by watchlisted funder " + short(c.devFunder.address) + (c.devFunder.offenseCount > 1 ? " (" + c.devFunder.offenseCount + " flagged launches)" : ""));
    }
  }
  const ev: string[] = [];
  if (c.bundle && c.bundle.nonDevBuyers > 0 && c.flags.some((f: any) => f.code === "bundle")) {
    ev.push(c.bundle.nonDevBuyers + " non-dev wallet" + (c.bundle.nonDevBuyers === 1 ? "" : "s") + " bought " + pctStr(c.bundle.nonDevPct) + " in slot 0/+1");
  }
  const dumped = c.flags.find((f: any) => f.code === "dev_dumped");
  if (dumped) {
    const m = String(dumped.text || "").match(/holds ([\d.]+%)/);
    ev.push("the dev dumped" + (c.bundle ? " its " + pctStr(c.bundle.devBoughtPct) + " buy" : "") + " to " + (m ? m[1] : "0%"));
  }
  let sharedSeen = false;
  const shared = c.flags.find((f: any) => f.code === "shared_funder");
  if (shared) ev.push(String(shared.text).replace(/^Shared funder /, "shared funder ").replace(" → ", " funded "));
    sharedSeen = true;
  if (ev.length) parts.push(ev.length > 2 || (sharedSeen && ev.length > 1) ? ev.join("; ") : ev.join(" and "));
  if (!parts.length) {
    if (v.status === "CLEAN") return who + " shows no trap signals in TrapWire's on-chain scan" + (c.dev ? " (deployer " + short(c.dev) + ")" : "") + ".";
    const top = c.flags.slice(0, 2).map((f: any) => String(f.text || f.code));
    return top.length ? who + ": " + top.join("; ") + "." : who + " is flagged from TrapWire records.";
  }
  let s = parts.join("; ");
  return s.charAt(0).toUpperCase() + s.slice(1) + ".";
}
