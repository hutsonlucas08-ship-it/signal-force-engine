// Receives Helius enhanced-transaction webhooks, detects buys by tracked wallets,
// records each as a signal and runs the Auditor on it. Leader buys/sells drive the PAPER copy-trader
// (simulated only: no keys, no real orders).
import { db } from '../../lib/db.mjs';
import { openFromSignal, leaderSold } from '../../lib/paper.mjs';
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

// A sell: the wallet sent a non-base token and got SOL or a base token back.
export function extractSells(txs, tracked) {
  const sells = [];
  for (const tx of Array.isArray(txs) ? txs : []) {
    if (tx?.transactionError) continue;
    const tt = tx.tokenTransfers ?? [];
    const nt = tx.nativeTransfers ?? [];
    const wallets = new Set(tt.map(t => t.fromUserAccount).filter(w => w && tracked.has(w)));
    for (const wallet of wallets) {
      const gotBase = nt.some(n => n.toUserAccount === wallet && n.amount > 0)
        || tt.some(t => t.toUserAccount === wallet && BASE_MINTS.has(t.mint) && t.tokenAmount > 0);
      if (!gotBase) continue;
      const received = new Set(tt.filter(t => t.toUserAccount === wallet).map(t => t.mint));
      for (const mint of new Set(tt.filter(t => t.fromUserAccount === wallet && !BASE_MINTS.has(t.mint) && t.tokenAmount > 0).map(t => t.mint))) {
        if (!received.has(mint)) sells.push({ signature: tx.signature, wallet, mint });
      }
    }
  }
  return sells;
}

export async function auditAndSave(rows) {
  if (!rows.length) return [];
  const out = [];
  const pairs = await dexPairs([...new Set(rows.map(r => r.mint))]).catch(e => { db.log('error', { where: 'dexPairs', msg: e.message }); return {}; });
  for (const r of rows) {
    const pair = pairs[r.mint];
    const a = await audit(r.mint, pair);
    const patch = {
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
    };
    await db.update('signals', `id=eq.${r.id}`, patch);
    out.push({ ...r, ...patch });
  }
  return out;
}

async function paperCopy(audited, sells) {
  const leaders = await db.select('leaders', 'select=wallet,hit_rate,copied&active=eq.true');
  const byWallet = new Map(leaders.map(l => [l.wallet, l]));
  for (const sig of audited) {
    const l = byWallet.get(sig.wallet);
    if (!l) continue;
    const r = await openFromSignal(sig, l).catch(e => ({ error: e.message }));
    await db.log('paper_signal', { wallet: sig.wallet, mint: sig.mint, symbol: sig.symbol, ...r });
  }
  for (const s of sells) {
    const r = await leaderSold(s.wallet, s.mint).catch(e => ({ error: e.message }));
    if (!r.none) await db.log('paper_signal', { wallet: s.wallet, mint: s.mint, leader_sold: true, ...r });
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
    const sells = extractSells(txs, tracked);
    await db.log('webhook', { txs: Array.isArray(txs) ? txs.length : 0, buys: buys.length, sells: sells.length });
    const saved = buys.length ? await db.insert('signals', buys, { ignoreDuplicates: true }) : [];
    const audited = await auditAndSave(saved ?? []);
    if (audited.length || sells.length) await paperCopy(audited, sells);
    return new Response(`recorded ${saved?.length ?? 0}`);
  } catch (e) {
    await db.log('error', { where: 'webhook', msg: String(e.message || e) });
    // Return 200 so Helius does not disable the webhook; rows left PENDING are re-audited by price-check.
    return new Response('error logged');
  }
};
