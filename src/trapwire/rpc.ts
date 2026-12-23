// TrapWire by Spookyghost — Solana JSON-RPC client for Workers (fetch-based, per-scan counters, bounded retries).

export const CU: Record<string, number> = {
  getTransaction: 40, getBlock: 40, getSignaturesForAddress: 40, getAccountInfo: 10, getBalance: 10,
  getTokenLargestAccounts: 10, getMultipleAccounts: 10, getTokenAccountsByOwner: 10, getSlot: 10,
};

export interface RpcStats { calls: Record<string, number>; retries429: number; failed: Record<string, number>; cu: number; total: number; }
export function newStats(): RpcStats { return { calls: {}, retries429: 0, failed: {}, cu: 0, total: 0 }; }
export function cuOf(stats: RpcStats): number {
  let cu = 0;
  for (const [m, n] of Object.entries(stats.calls)) cu += (CU[m] ?? 0) * n;
  return cu;
}

export class RpcError extends Error {}
export class RpcBudgetExceeded extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class RpcClient {
  constructor(private url: string, public stats: RpcStats, private maxCalls = 140, private deadline = Date.now() + 60_000) {}

  get remainingMs(): number { return this.deadline - Date.now(); }

  async call<T = any>(method: string, params: unknown[]): Promise<T> {
    const isPublic = this.url.includes("api.mainnet-beta.solana.com");
    const maxRetries = method === "getTokenLargestAccounts" && isPublic ? 1 : 4;
    let attempt = 0;
    while (true) {
      if (this.stats.total >= this.maxCalls) throw new RpcBudgetExceeded("rpc call budget reached");
      if (this.remainingMs < 1500) throw new RpcBudgetExceeded("scan time budget reached");
      this.stats.total++;
      this.stats.calls[method] = (this.stats.calls[method] || 0) + 1;
      let res: any;
      try {
        const r = await fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(Math.max(2000, Math.min(20000, this.remainingMs))),
        });
        if (r.status === 429 || r.status >= 500) res = { throttled: true };
        else res = await r.json();
        if (res?.error && (res.error.code === 429 || /rate|too many/i.test(res.error.message || ""))) res = { throttled: true };
      } catch (e: any) {
        res = { netError: String(e?.message || e) };
      }
      if (res.throttled || res.netError) {
        if (attempt++ < maxRetries && this.remainingMs > 4000) {
          if (res.throttled) this.stats.retries429++;
          await sleep(Math.min(6000, 500 * 2 ** attempt) + Math.random() * 250);
          continue;
        }
        this.stats.failed[method] = (this.stats.failed[method] || 0) + 1;
        throw new RpcError(method + " failed after retries: " + (res.throttled ? "429 throttled" : res.netError));
      }
      if (res.error) {
        this.stats.failed[method] = (this.stats.failed[method] || 0) + 1;
        throw new RpcError(method + " error: " + JSON.stringify(res.error).slice(0, 200));
      }
      return res.result as T;
    }
  }
}
