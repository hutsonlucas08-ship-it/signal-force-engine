// Public read-only feed of the PAPER copy-trader for the website (cached 20s at the CDN).
import { db } from '../../lib/db.mjs';
import { equityOf, PAPER_CONFIG } from '../../lib/paper.mjs';

export const config = { path: '/api/paper' };

export default async () => {
  try {
    const [acct] = await db.select('paper_account', 'select=*&id=eq.1');
    const open = await db.select('paper_positions', 'select=id,mint,symbol,leader,opened_at,entry_price,size_usd,remaining_qty,qty,last_price,peak_price,tp1_done,tp2_done&status=eq.open&order=opened_at.desc');
    const closed = await db.select('paper_positions', 'select=id,mint,symbol,leader,opened_at,closed_at,size_usd,realized_usd,exit_reason&status=eq.closed&order=closed_at.desc&limit=50');
    const curve = await db.select('paper_equity', 'select=at,equity&order=at.desc&limit=500');
    const leaders = await db.select('leaders', 'select=wallet,hit_rate,tokens,active,copied,wins,paper_pnl,bench_reason&order=paper_pnl.desc&limit=50');
    const allClosed = await db.select('paper_positions', 'select=realized_usd&status=eq.closed');
    const wins = allClosed.filter(p => Number(p.realized_usd) > 0).length;
    const equity = equityOf(acct, open);
    const body = {
      mode: 'PAPER',
      start_equity: Number(acct.start_equity), equity: Number(equity.toFixed(2)), cash: Number(Number(acct.cash).toFixed(2)),
      realized_pnl: Number(Number(acct.realized_pnl).toFixed(2)), fees_paid: Number(Number(acct.fees_paid).toFixed(2)),
      return_pct: Number(((equity / Number(acct.start_equity) - 1) * 100).toFixed(2)),
      trades: allClosed.length, win_rate: allClosed.length ? Number((wins / allClosed.length).toFixed(3)) : null,
      halted_until: acct.halted_until, open, closed, curve: curve.reverse(),
      leaders, active_leaders: leaders.filter(l => l.active).length,
      rules: { stop_pct: PAPER_CONFIG.stop_pct, tp1: PAPER_CONFIG.tp1_gain_pct, tp2: PAPER_CONFIG.tp2_gain_pct, max_open: PAPER_CONFIG.max_open, risk_pct: PAPER_CONFIG.base_risk_pct },
    };
    return Response.json(body, { headers: { 'Netlify-CDN-Cache-Control': 'public, s-maxage=20, stale-while-revalidate=60', 'Cache-Control': 'no-store' } });
  } catch (e) {
    return Response.json({ error: 'paper trader not set up yet', detail: String(e.message || e).slice(0, 200) }, { status: 200 });
  }
};
