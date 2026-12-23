// TrapWire by Spookyghost — scan router: pump.fun launches keep the full block-0 bundle deep scan; every other
// SPL / Token-2022 mint (and pump.fun launches whose history is too deep to page) gets the Universal Solana Mint Scan.
import { RpcClient, newStats } from "./rpc";
import { deepScan, type ScanResult } from "./scan";
import { detectPumpfun, universalScan, NotAMintError } from "./universal";

export { NotAMintError };

export async function scanMintAny(db: D1Database, rpcUrl: string, mint: string, trigger: string, budgetMs = 55_000): Promise<ScanResult | any> {
  const t0 = Date.now();
  const probe = new RpcClient(rpcUrl, newStats(), 6, t0 + 12_000);
  const det = await detectPumpfun(probe, mint);
  const notes: string[] = [];
  if (det.isPump || det.error) {
    try {
      return await deepScan(db, rpcUrl, mint, trigger, budgetMs);
    } catch (e: any) {
      const msg = String(e?.message || e);
      if (!/not a pump\.fun launch|creation tx unavailable|no signatures for mint/.test(msg)) throw e;
      notes.push("pump.fun deep scan unavailable: " + msg.slice(0, 160));
      return await universalScan(db, rpcUrl, mint, trigger, { isPumpfun: det.isPump || /creation tx unavailable/.test(msg), notes, budgetMs: 30_000 });
    }
  }
  return await universalScan(db, rpcUrl, mint, trigger, { isPumpfun: false, budgetMs: 30_000 });
}
