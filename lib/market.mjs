// Market data: DexScreener (prices, liquidity, pool age) and Helius RPC (on-chain token facts).
import { ed25519 } from '@noble/curves/ed25519';

// Base58 decode (Solana addresses). Small and dependency-free.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(str) {
  let n = 0n;
  for (const ch of str) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error('bad base58');
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n % 256n)); n /= 256n; }
  for (const ch of str) { if (ch === '1') bytes.unshift(0); else break; }
  return Uint8Array.from(bytes);
}

// Real wallets are points on the ed25519 curve; program-derived addresses (pools,
// bonding curves, lockers) are deliberately off-curve.
export function isOnCurve(address) {
  try {
    const b = b58decode(address);
    if (b.length !== 32) return false;
    ed25519.ExtendedPoint.fromHex(b);
    return true;
  } catch { return false; }
}

export const BASE_MINTS = new Set([
  'So11111111111111111111111111111111111111112', // wrapped SOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);

// Returns { [mint]: bestPair } choosing the pair with the most USD liquidity. Up to 30 mints per call.
export async function dexPairs(mints) {
  const out = {};
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${chunk.join(',')}`);
    if (!res.ok) throw new Error(`DexScreener ${res.status}`);
    const pairs = await res.json();
    for (const p of Array.isArray(pairs) ? pairs : []) {
      const mint = p?.baseToken?.address;
      if (!mint || !chunk.includes(mint)) continue;
      const liq = p?.liquidity?.usd ?? 0;
      if (!out[mint] || liq > (out[mint]?.liquidity?.usd ?? 0)) out[mint] = p;
    }
  }
  return out;
}

async function rpc(method, params) {
  const key = process.env.HELIUS_API_KEY;
  if (!key) throw new Error('HELIUS_API_KEY is not set');
  const res = await fetch(`https://mainnet.helius-rpc.com/?api-key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
  return j.result;
}

// Mint/freeze authority, supply, and the share of supply held by the top 10 non-program wallets.
export async function tokenFacts(mint) {
  const acct = await rpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }]);
  const info = acct?.value?.data?.parsed?.info;
  if (!info) throw new Error('mint account not found');
  const decimals = info.decimals;
  const supply = Number(info.supply) / 10 ** decimals;

  const largest = await rpc('getTokenLargestAccounts', [mint]);
  const accounts = largest?.value ?? [];
  let top10Pct = null;
  let excludedProgramOwned = 0;
  if (accounts.length && supply > 0) {
    const owners = await rpc('getMultipleAccounts', [accounts.map(a => a.address), { encoding: 'jsonParsed' }]);
    const holders = [];
    accounts.forEach((a, i) => {
      const owner = owners?.value?.[i]?.data?.parsed?.info?.owner;
      // Pools, bonding curves and lockers are owned by program addresses (off the ed25519 curve).
      // Real wallets are on-curve. Count only on-curve owners as "holders".
      let onCurve = false;
      onCurve = owner ? isOnCurve(owner) : false;
      if (onCurve) holders.push(Number(a.uiAmount ?? 0));
      else excludedProgramOwned++;
    });
    holders.sort((x, y) => y - x);
    const top10 = holders.slice(0, 10).reduce((s, v) => s + v, 0);
    top10Pct = (top10 / supply) * 100;
  }
  return {
    mintAuthority: info.mintAuthority ?? null,
    freezeAuthority: info.freezeAuthority ?? null,
    supply,
    top10Pct,
    excludedProgramOwned,
  };
}
