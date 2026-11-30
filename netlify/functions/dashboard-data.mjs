// Read-only data for the dashboard. Exposes no secrets and no wallet keys.
import { db } from '../../lib/db.mjs';
import { AUDITOR_CONFIG } from '../../lib/auditor.mjs';

export const config = { path: '/api/dashboard' };

const ret = (p, e) => (p === null || p === undefined || !e ? null : (Number(p) / Number(e) - 1) * 100);

export default async () => {
  try {
    const [summaryRows, topWallets] = await Promise.all([
      db.select('scout_summary', 'select=*').catch(() => []),
      db.select('wallet_scores', 'select=*&tokens=gte.5&order=hit_rate.desc,tokens.desc&limit=30').catch(() => []),
    ]);
    const scout = { summary: summaryRows[0] ?? null, top: topWallets };
    const [signals, wallets, events] = await Promise.all([
      db.select('signals', 'select=id,received_at,block_time,wallet,mint,symbol,sol_spent,verdict,kill_reasons,entry_price,liquidity_usd,price_5m,price_15m,price_1h,price_4h,max_price,rugged,dex&order=received_at.desc&limit=300'),
      db.select('wallets', 'select=address,label&active=eq.true'),
      db.select('events', 'select=at,kind,detail&order=at.desc&limit=30'),
    ]);

    const killCounts = {};
    for (const s of signals) for (const k of s.kill_reasons || []) {
      const code = k.split(' ')[0];
      killCounts[code] = (killCounts[code] || 0) + 1;
    }

    // Average outcome of PASS vs KILL signals at each checkpoint (rugs count as -100%).
    const outcome = {};
    for (const v of ['PASS', 'KILL']) {
      outcome[v] = {};
      for (const col of ['price_5m', 'price_15m', 'price_1h', 'price_4h']) {
        const rs = signals.filter(s => s.verdict === v && s[col] !== null && s.entry_price).map(s => ret(s[col], s.entry_price));
        outcome[v][col] = { n: rs.length, avg_pct: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null };
      }
    }

    const lastWebhook = events.find(e => e.kind === 'webhook')?.at ?? null;
    const lastPriceCheck = events.find(e => e.kind === 'price_check')?.at ?? null;

    return Response.json({
      generated_at: new Date().toISOString(),
      mode: 'RECORD ONLY',
      auditor: AUDITOR_CONFIG,
      wallets_tracked: wallets.length,
      counts: {
        signals: signals.length,
        pass: signals.filter(s => s.verdict === 'PASS').length,
        kill: signals.filter(s => s.verdict === 'KILL').length,
        pending: signals.filter(s => s.verdict === 'PENDING').length,
      },
      kill_counts: killCounts,
      outcome,
      scout,
      events: events.slice(0, 25),
      health: { last_webhook: lastWebhook, last_price_check: lastPriceCheck, recent_errors: events.filter(e => e.kind === 'error').slice(0, 5) },
      signals: signals.slice(0, 100).map(s => ({ ...s, ret_5m: ret(s.price_5m, s.entry_price), ret_15m: ret(s.price_15m, s.entry_price), ret_1h: ret(s.price_1h, s.entry_price), ret_4h: ret(s.price_4h, s.entry_price) })),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
};
