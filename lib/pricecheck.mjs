// Fills in what the price did after each signal: +5m, +15m, +1h, +4h.
import { db } from './db.mjs';
import { dexPairs } from './market.mjs';
import { auditAndSave } from '../netlify/functions/helius-webhook.mjs';

const CHECKPOINTS = [['price_5m', 5], ['price_15m', 15], ['price_1h', 60], ['price_4h', 240]];
const RUG_LIQUIDITY_USD = 1000;

export async function runPriceCheck(now = Date.now()) {
  const summary = { reaudited: 0, filled: {} };

  // Retry audits that did not finish inside the webhook call.
  const pendingBefore = new Date(now - 60e3).toISOString();
  const pending = await db.select('signals', `select=id,mint&verdict=eq.PENDING&received_at=lt.${pendingBefore}&limit=15`);
  if (pending.length) { await auditAndSave(pending); summary.reaudited = pending.length; }

  for (const [col, minutes] of CHECKPOINTS) {
    const dueBefore = new Date(now - minutes * 60e3).toISOString();
    const notOlderThan = new Date(now - (minutes + 360) * 60e3).toISOString();
    const rows = await db.select('signals',
      `select=id,mint,entry_price,max_price,min_price&${col}=is.null&verdict=neq.PENDING&received_at=lt.${dueBefore}&received_at=gt.${notOlderThan}&order=received_at.asc&limit=90`);
    if (!rows.length) continue;
    const pairs = await dexPairs([...new Set(rows.map(r => r.mint))]);
    for (const r of rows) {
      const p = pairs[r.mint];
      const price = p?.priceUsd ? Number(p.priceUsd) : null;
      const liq = p?.liquidity?.usd ?? null;
      const patch = { [col]: price ?? 0, last_checked_at: new Date(now).toISOString() };
      if (price !== null) {
        patch.max_price = Math.max(price, r.max_price ?? price);
        patch.min_price = Math.min(price, r.min_price ?? price);
      }
      if (col === 'price_4h') patch.liquidity_4h = liq;
      if (price === null || (liq !== null && liq < RUG_LIQUIDITY_USD)) patch.rugged = true;
      await db.update('signals', `id=eq.${r.id}`, patch);
    }
    summary.filled[col] = rows.length;
  }
  await db.log('price_check', summary);
  return summary;
}
