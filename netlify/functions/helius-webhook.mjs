// Receives Helius enhanced-transaction webhooks, detects buys by tracked wallets,
// records each as a signal and runs the Auditor on it. Records only: never trades.
import { db } from '../../lib/db.mjs';
import { BASE_MINTS, dexPairs } from '../../lib/market.mjs';
import { audit } from '../../lib/auditor.mjs';

export const config = { path: '/api/helius' };

export function extractBuys(txs, tracked) {
  const buys = [];
  for (const tx of Array.isArray(txs) ? txs : []) {
    if (tx?.transactionError) continue;
    const tt = tx.tokenTransfers ?? [];
    const nt = tx.nativeTransfers ?? [];
    const involved = new Set([tx.feePayer, ...tt.flatMap(t => [t.fromUserAccount, t.toUserAccount]), ...nt.map(n => n.fromUserAccount)]);
    for (const wallet of involved) {
      if (!wallet || !tracked.has(wallet)) continue;
      const solOut = nt.filter(n => n.fromUserAccount === wallet).reduce((s, n) => s + (n.amount || 0), 0) / 1e9
        + tt.filter(t => t.fromUserAccount === wallet && t.mint === 'So11111111111111111111111111111111111111112').reduce((s, t) => s + (t.tokenAmount || 0), 0);
      const baseOut = tt.some(t => t.fromUserAccount === wallet && BASE_MINTS.has(t.mint) && t.tokenAmount > 0);
      if (solOut <= 0 && !baseOut) continue; // nothing paid: airdrop or transfer, not a buy
      const sent = new Set(tt.filter(t => t.fromUserAccount === wallet).map(t => t.mint));
      const got = new Map();
      for (const t of tt) {
        if (t.toUserAccount !== wallet || BASE_MINTS.has(t.mint) || sent.has(t.mint) || !(t.tokenAmount > 0)) continue;
        got.set(t.mint, (got.get(t.mint) || 0) + t.tokenAmount);
      }
      for (const [mint, amount] of got) {
        buys.push({
          signature: tx.signature,
          wallet,
          mint,
          token_amount: amount,
          sol_spent: solOut > 0 ? Number(solOut.toFixed(6)) : null,
          block_time: tx.timestamp ? new Date(tx.timestamp * 1000).toISOString() : null,
        });
      }
    }
  }
  return buys;
}

export async function auditAndSave(rows) {
  if (!rows.length) return;
  const pairs = await dexPairs([...new Set(rows.map(r => r.mint))]).catch(e => { db.log('error', { where: 'dexPairs', msg: e.message }); return {}; });
  for (const r of rows) {
    const pair = pairs[r.mint];
    const a = await audit(r.mint, pair);
    await db.update('signals', `id=eq.${r.id}`, {
      verdict: a.verdict,
      kill_reasons: a.kill_reasons,
      checks: a.checks,
      symbol: pair?.baseToken?.symbol ?? null,
      entry_price: pair?.priceUsd ? Number(pair.priceUsd) : null,
      liquidity_usd: pair?.liquidity?.usd ?? null,
      pair_created_at: pair?.pairCreatedAt ? new Date(pair.pairCreatedAt).toISOString() : null,
      pair_address: pair?.pairAddress ?? null,
      dex: pair?.dexId ?? null,
      max_price: pair?.priceUsd ? Number(pair.priceUsd) : null,
      min_price: pair?.priceUsd ? Number(pair.priceUsd) : null,
    });
  }
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('ok');
  const secret = process.env.HELIUS_WEBHOOK_SECRET;
  if (!secret || req.headers.get('authorization') !== secret) return new Response('unauthorized', { status: 401 });

  let txs;
  try { txs = await req.json(); } catch { return new Response('bad json', { status: 400 }); }

  try {
    const wallets = await db.select('wallets', 'select=address&active=eq.true');
    const tracked = new Set(wallets.map(w => w.address));
    const buys = extractBuys(txs, tracked);
    await db.log('webhook', { txs: Array.isArray(txs) ? txs.length : 0, buys: buys.length });
    if (!buys.length) return new Response('no buys');
    const saved = await db.insert('signals', buys, { ignoreDuplicates: true });
    await auditAndSave(saved ?? []);
    return new Response(`recorded ${saved?.length ?? 0}`);
  } catch (e) {
    await db.log('error', { where: 'webhook', msg: String(e.message || e) });
    // Return 200 so Helius does not disable the webhook; rows left PENDING are re-audited by price-check.
    return new Response('error logged');
  }
};
