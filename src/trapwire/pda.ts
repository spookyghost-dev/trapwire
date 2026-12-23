// TrapWire by Spookyghost — minimal Solana PDA derivation for Workers (WebCrypto SHA-256, no Node modules).
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function b58d(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error("invalid base58");
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  let z = 0;
  for (const c of s) { if (c === "1") z++; else break; }
  return new Uint8Array([...new Array(z).fill(0), ...bytes]);
}

export function b58e(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x === 0) s = "1" + s; else break; }
  return s;
}

const P = (1n << 255n) - 19n;
function modpow(a: bigint, e: bigint): bigint { let r = 1n; a %= P; while (e > 0n) { if (e & 1n) r = (r * a) % P; a = (a * a) % P; e >>= 1n; } return r; }
function modinv(a: bigint): bigint { return modpow((a % P + P) % P, P - 2n); }
const D = (((-121665n * modinv(121666n)) % P) + P) % P;

/** True if the 32-byte value is a valid ed25519 curve point (i.e. NOT a valid PDA). */
export function onCurve(b: Uint8Array): boolean {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(b[i] & (i === 31 ? 0x7f : 0xff));
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  const x2 = (u * modinv(v)) % P;
  if (x2 === 0n) return true;
  return modpow(x2, (P - 1n) / 2n) === 1n;
}

const enc = new TextEncoder();
export async function findPda(seeds: Uint8Array[], program: string): Promise<{ pda: string; bump: number }> {
  const prog = b58d(program);
  const marker = enc.encode("ProgramDerivedAddress");
  for (let bump = 255; bump >= 0; bump--) {
    const parts = [...seeds, new Uint8Array([bump]), prog, marker];
    const len = parts.reduce((s, p) => s + p.length, 0);
    const buf = new Uint8Array(len);
    let off = 0;
    for (const p of parts) { buf.set(p, off); off += p.length; }
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    if (!onCurve(d)) return { pda: b58e(d), bump };
  }
  throw new Error("no pda");
}

export function pumpBondingCurve(mint: string): Promise<string> {
  return findPda([enc.encode("bonding-curve"), b58d(mint)], "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P").then((r) => r.pda);
}
