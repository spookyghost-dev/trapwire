# TrapWire by Spookyghost

**Solana rug, slot-0 bundle, and serial-rugger detector.** TrapWire gives read-only, on-chain receipts for bundled, dumped, cloned, and repeat-rugger launches, with clickable Solscan proof. No wallet connect.

- Live: https://spookyghost.dev/trapwire/
- X: https://x.com/spookyghost_0x

## What's inside

| Path | Description |
| --- | --- |
| `extension/` | Chrome MV3 extension. Shows live TRAP / WARN / CLEAN badges on pump.fun and DexScreener token pages. |
| `src/trapwire/` | Cloudflare Workers API and scanner: deep scan, slot-0 bundle and sniper detection, clone detection, Dirty Dev / funder watchlists, on-chain proof, D1 storage. |
| `src/index.ts` | Worker entry that routes `/trapwire/*` to the TrapWire handler. |
| `web/` | Hub page, styles, client JS, and privacy page (embedded into the Worker via `src/trapwire/assets.ts`). |
| `schema/schema.sql` | D1 schema (structure only). |
| `wrangler.jsonc` | Worker config. Set your own D1 database ID and provide `SOLANA_RPC_URL` as a Worker secret. |

## API

- `GET /trapwire/api/check/<mint>`: scan a token mint and return verdict, trap score, flags, and proof.
- `GET /trapwire/api/flags`: recent flagged launches.
- `GET /trapwire/api/watchlist`: flagged dev / funder watchlist summary.
- `GET /trapwire/health`: service health.

## Local development

Requirements: Node.js 20+, a Solana RPC endpoint.

```bash
npm install
npx wrangler d1 create trapwire-db          # copy the database_id into wrangler.jsonc
npx wrangler d1 execute trapwire-db --local --file schema/schema.sql
echo 'SOLANA_RPC_URL=<your solana rpc url>' > .dev.vars
npm run dev                                  # or: npx wrangler dev
```

Open http://localhost:8787/trapwire/.

### Load the Chrome extension

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder.
3. Visit a pump.fun or DexScreener token page to see the TrapWire badge.

## Disclaimer

TrapWire is an informational, read-only tool. Verdicts are heuristics based on public on-chain data and are not financial advice.
