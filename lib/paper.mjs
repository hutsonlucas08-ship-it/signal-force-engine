// Paper copy-trader. Copies buys of leader wallets (top scout wallets) that pass the Auditor,
// with simulated fills at real prices plus slippage and fees. PAPER ONLY: no keys, no wallet, no orders.
import { db } from './db.mjs';
import { dexPairs } from './market.mjs';

export const PAPER_CONFIG = {
  base_risk_pct: 3,           // % of equity per trade before the leader weighting
  min_trade_usd: 5,
  max_pool_share_pct: 2,      // never size above 2% of pool liquidity (price impact)
  max_open: 8,
  max_new_per_hour: 6,
  daily_loss_stop_pct: 10,    // down 10% on the UTC day -> no new entries until midnight
  min_leader_buy_sol: 0.1,    // ignore a leader's dust buys
  max_signal_age_sec: 180,    // too old to copy
  mint_cooldown_hours: 24,    // don't re-enter a token we already traded today
  latency_haircut_pct: 1,     // price moves between the leader's buy and ours
  fee_pct: 0.5,               // swap fee + priority fee, each side
  stop_pct: 25,
  tp1_gain_pct: 60,  tp1_sell_frac: 0.4,
  tp2_gain_pct: 150, tp2_sell_frac: 0.3,
  trail_after_tp1_pct: 30,    // after TP1, sell the rest 30% below the peak
  early_trail_arm_pct: 30,    // before TP1: once up 30%, protect it...
  early_trail_pct: 25,        // ...by selling 25% below the peak
  time_stop_hours: 4, time_stop_min_gain_pct: 20,
  max_hold_hours: 24,
  rug_liquidity_usd: 1000,
  no_price_grace_min: 30,
};

// ---------- pure helpers (unit-tested) ----------

export function sizeFor({ equity, hitRate, liquidity }, c = PAPER_CONFIG) {
  const weight = Math.min(1.5, Math.max(0.5, (hitRate ?? 0.4) / 0.4));   // better leaders get bigger size
  let usd = equity * (c.base_risk_pct / 100) * weight;
  if (liquidity) usd = Math.min(usd, liquidity * (c.max_pool_share_pct / 100));
  return usd >= c.min_trade_usd ? Number(usd.toFixed(2)) : 0;
}

// Constant-product price impact is roughly 2 x trade size / pool liquidity, plus a latency haircut.
export function fillPrice(side, price, usd, liquidity, c = PAPER_CONFIG) {
  const impact = liquidity ? (2 * usd) / liquidity : 0.05;
  const slip = c.latency_haircut_pct / 100 + impact;
  return side === 'buy' ? price * (1 + slip) : price * Math.max(0, 1 - slip);
}

// What to sell now. Returns [{ qty, reason }] (qty in tokens) and the updated peak/flags.
export function decideExits(pos, price, liquidity, now, c = PAPER_CONFIG) {
  const out = { sells: [], peak: Number(pos.peak_price), tp1: pos.tp1_done, tp2: pos.tp2_done };
  const ageH = (now - Date.parse(pos.opened_at)) / 3.6e6;
  let left = Number(pos.remaining_qty);
  const all = reason => { if (left > 0) out.sells.push({ qty: left, reason, price }); left = 0; };

  if (price == null) {
    const since = pos.last_checked_at && pos.last_price != null ? (now - Date.parse(pos.last_checked_at)) / 6e4 : ageH * 60;
    if (since >= c.no_price_grace_min) { out.sells.push({ qty: left, reason: 'no market (rugged or delisted)', price: 0 }); left = 0; }
    return out;
  }
  if (liquidity != null && liquidity < c.rug_liquidity_usd) { out.sells.push({ qty: left, reason: 'liquidity pulled (rug)', price: 0 }); return out; }

  out.peak = Math.max(Number(pos.peak_price), price);
  const gain = (price / pos.entry_price - 1) * 100;
  const peakGain = (out.peak / pos.entry_price - 1) * 100;
  const qty0 = Number(pos.qty);

  if (gain <= -c.stop_pct) { all(`stop loss ${gain.toFixed(0)}%`); return out; }
  if (!out.tp1 && gain >= c.tp1_gain_pct) {
    const q = Math.min(left, qty0 * c.tp1_sell_frac); out.sells.push({ qty: q, reason: `take profit 1 (+${gain.toFixed(0)}%)`, price }); left -= q; out.tp1 = true;
  }
  if (!out.tp2 && gain >= c.tp2_gain_pct) {
    const q = Math.min(left, qty0 * c.tp2_sell_frac); out.sells.push({ qty: q, reason: `take profit 2 (+${gain.toFixed(0)}%)`, price }); left -= q; out.tp2 = true;
  }
  if (out.tp1 && price <= out.peak * (1 - c.trail_after_tp1_pct / 100)) { all(`trailing stop (${c.trail_after_tp1_pct}% off peak)`); return out; }
  if (!out.tp1 && peakGain >= c.early_trail_arm_pct && price <= out.peak * (1 - c.early_trail_pct / 100)) { all('trailing stop (gave back gains)'); return out; }
  if (ageH >= c.max_hold_hours) { all('max hold time'); return out; }
  if (!out.tp1 && ageH >= c.time_stop_hours && gain < c.time_stop_min_gain_pct) { all(`time stop after ${c.time_stop_hours}h`); return out; }
  return out;
}

// ---------- database operations ----------

const iso = ms => new Date(ms).toISOString();

async function account() { return (await db.select('paper_account', 'select=*&id=eq.1'))[0]; }

async function openPositions() { return db.select('paper_positions', 'select=*&status=eq.open&order=opened_at.asc'); }

export function equityOf(acct, positions) {
  return Number(acct.cash) + positions.reduce((s, p) => s + Number(p.remaining_qty) * Number(p.last_price ?? p.entry_price), 0);
}

// Called by the webhook for each audited buy by a leader. Returns { opened } or { skipped: reason }.
export async function openFromSignal(sig, leader, now = Date.now(), c = PAPER_CONFIG) {
  if (sig.verdict !== 'PASS') return { skipped: 'auditor: ' + (sig.kill_reasons?.[0] ?? 'kill') };
  if (!sig.entry_price) return { skipped: 'no price' };
  if ((sig.sol_spent ?? 0) < c.min_leader_buy_sol) return { skipped: 'leader buy too small' };
  if (sig.block_time && (now - Date.parse(sig.block_time)) / 1000 > c.max_signal_age_sec) return { skipped: 'signal too old' };

  const acct = await account();
  if (acct.halted_until && Date.parse(acct.halted_until) > now) return { skipped: 'daily loss stop' };
  const open = await openPositions();
  if (open.length >= c.max_open) return { skipped: 'max open positions' };
  if (open.some(p => p.mint === sig.mint)) return { skipped: 'already holding' };
  const recent = await db.select('paper_positions', `select=id,mint,opened_at&opened_at=gt.${iso(now - c.mint_cooldown_hours * 3.6e6)}`);
  if (recent.some(p => p.mint === sig.mint)) return { skipped: 'token cooldown' };
  if (recent.filter(p => Date.parse(p.opened_at) > now - 3.6e6).length >= c.max_new_per_hour) return { skipped: 'max new per hour' };

  const equity = equityOf(acct, open);
  const usd = Math.min(sizeFor({ equity, hitRate: leader?.hit_rate, liquidity: sig.liquidity_usd }), Number(acct.cash));
  if (!usd) return { skipped: 'size too small' };
  const price = fillPrice('buy', Number(sig.entry_price), usd, sig.liquidity_usd);
  const fee = usd * c.fee_pct / 100;
  const qty = (usd - fee) / price;

  const [pos] = await db.insert('paper_positions', [{
    mint: sig.mint, symbol: sig.symbol, pair_address: sig.pair_address, leader: sig.wallet, signal_id: sig.id,
    opened_at: iso(now), entry_price: price, ref_price: sig.entry_price, size_usd: usd, qty, remaining_qty: qty,
    peak_price: price, last_price: sig.entry_price, last_liquidity: sig.liquidity_usd, last_checked_at: iso(now),
  }]);
  await db.insert('paper_fills', [{ position_id: pos.id, side: 'buy', qty, price, usd, fee_usd: fee, reason: `copy ${sig.wallet.slice(0, 4)}… buy` }]);
  await db.rpc('paper_cash', { p_delta: -usd, p_fee: fee, p_realized: 0 });
  await db.update('leaders', `wallet=eq.${sig.wallet}`, { copied: (leader?.copied ?? 0) + 1 });
  return { opened: pos.id, usd };
}

async function sell(pos, qty, marketPrice, liquidity, reason, c = PAPER_CONFIG) {
  const grossAtMarket = qty * marketPrice;
  const price = marketPrice > 0 ? fillPrice('sell', marketPrice, grossAtMarket, liquidity) : 0;
  const usd = qty * price;
  const fee = usd * c.fee_pct / 100;
  const costBasis = Number(pos.size_usd) * (qty / Number(pos.qty));
  const realized = usd - fee - costBasis;
  await db.insert('paper_fills', [{ position_id: pos.id, side: 'sell', qty, price, usd, fee_usd: fee, reason }]);
  await db.rpc('paper_cash', { p_delta: usd - fee, p_fee: fee, p_realized: realized });
  return { usd: usd - fee, realized };
}

async function applyExits(pos, decision, liquidity, now) {
  let remaining = Number(pos.remaining_qty);
  let proceeds = Number(pos.proceeds_usd);
  let lastReason = null;
  for (const s of decision.sells) {
    const r = await sell(pos, s.qty, s.price, liquidity, s.reason);
    remaining -= s.qty; proceeds += r.usd; lastReason = s.reason;
  }
  const closed = remaining <= Number(pos.qty) * 1e-6;
  const patch = { remaining_qty: closed ? 0 : remaining, proceeds_usd: proceeds, peak_price: decision.peak,
    tp1_done: decision.tp1, tp2_done: decision.tp2 };
  if (closed) {
    const realized = proceeds - Number(pos.size_usd);
    Object.assign(patch, { status: 'closed', closed_at: iso(now), exit_reason: lastReason, realized_usd: Number(realized.toFixed(4)) });
    await db.rpc('leader_result', { p_wallet: pos.leader, p_pnl: realized, p_win: realized > 0 });
  }
  await db.update('paper_positions', `id=eq.${pos.id}`, patch);
  return closed;
}

// Every minute: re-price open positions, take exits, enforce the daily stop, snapshot equity.
export async function managePositions(now = Date.now(), c = PAPER_CONFIG) {
  const open = await openPositions();
  const s = { open: open.length, sells: 0, closed: 0 };
  const pairs = open.length ? await dexPairs([...new Set(open.map(p => p.mint))]) : {};
  for (const p of open) {
    const pair = pairs[p.mint];
    const price = pair?.priceUsd ? Number(pair.priceUsd) : null;
    const liq = pair?.liquidity?.usd ?? null;
    const d = decideExits(p, price, liq, now, c);
    if (price != null) await db.update('paper_positions', `id=eq.${p.id}`, { last_price: price, last_liquidity: liq, last_checked_at: iso(now) });
    if (d.sells.length || d.peak !== Number(p.peak_price)) {
      s.sells += d.sells.length;
      if (await applyExits({ ...p, last_price: price ?? p.last_price }, d, liq, now)) s.closed++;
    }
  }

  // Daily loss stop and day roll (UTC).
  const acct = await account();
  const stillOpen = await openPositions();
  const equity = equityOf(acct, stillOpen);
  const today = new Date(now).toISOString().slice(0, 10);
  if (acct.day !== today) {
    await db.update('paper_account', 'id=eq.1', { day: today, day_start_equity: equity, halted_until: null });
  } else if (!acct.halted_until && equity <= Number(acct.day_start_equity) * (1 - c.daily_loss_stop_pct / 100)) {
    const midnight = Date.parse(today + 'T00:00:00Z') + 864e5;
    await db.update('paper_account', 'id=eq.1', { halted_until: iso(midnight) });
    s.halted = true;
  }
  if (new Date(now).getUTCMinutes() % 10 === 0) {
    await db.insert('paper_equity', [{ at: iso(now), equity: Number(equity.toFixed(2)), open_positions: stillOpen.length }], { ignoreDuplicates: true, onConflict: 'at' });
  }
  s.equity = Number(equity.toFixed(2));
  await db.log('paper', s);
  return s;
}

// A leader sold a token we copied: sell ours too.
export async function leaderSold(wallet, mint, now = Date.now()) {
  const pos = (await db.select('paper_positions', `select=*&status=eq.open&mint=eq.${mint}&leader=eq.${wallet}`))[0];
  if (!pos) return { none: true };
  const pair = (await dexPairs([mint]))[mint];
  // No quote right now: use the last price we saw rather than booking a fake total loss.
  const price = pair?.priceUsd ? Number(pair.priceUsd) : Number(pos.last_price ?? pos.entry_price);
  const liq = pair?.liquidity?.usd ?? pos.last_liquidity ?? null;
  const d = { sells: [{ qty: Number(pos.remaining_qty), reason: 'leader sold', price }], peak: Math.max(Number(pos.peak_price), price), tp1: pos.tp1_done, tp2: pos.tp2_done };
  await applyExits(pos, d, liq, now);
  return { closed: pos.id };
}
