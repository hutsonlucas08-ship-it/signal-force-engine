// Public, read-only live feed for the website: scout stats, newest pools, latest wallet buys, top wallets.
// Cached briefly at Netlify's CDN so visitors share one database read.
import { db } from '../../lib/db.mjs';

export const config = { path: '/api/live' };

export default async () => {
  try {
    const [summary, pools, buys, top, events] = await Promise.all([
      db.select('scout_summary', 'select=*'),
      db.select('gt_pools', 'select=pool,symbol,dex,created_at,buyers,trades_read_at,status&status=in.(read,labeled)&order=trades_read_at.desc&limit=16'),
      db.select('gt_buys', 'select=pool,wallet,first_buy_at,usd,rank,launch_window,gt_pools(symbol,created_at)&order=first_buy_at.desc&limit=80'),
      db.select('wallet_scores', 'select=wallet,tokens,pumps,rugs,hit_rate,avg_usd,last_seen&tokens=gte.5&order=hit_rate.desc,tokens.desc&limit=12'),
      db.select('events', 'select=at,kind&kind=eq.scout&order=at.desc&limit=1'),
    ]);
    return Response.json({
      generated_at: new Date().toISOString(),
      summary: summary[0] ?? {},
      last_scout_run: events[0]?.at ?? null,
      pools,
      buys: buys.map(b => ({
        wallet: b.wallet, pool: b.pool, symbol: b.gt_pools?.symbol ?? null, usd: b.usd, rank: b.rank,
        at: b.first_buy_at, sniper: b.launch_window,
        secs_after_launch: b.gt_pools?.created_at ? Math.max(0, Math.round((Date.parse(b.first_buy_at) - Date.parse(b.gt_pools.created_at)) / 1000)) : null,
      })),
      top,
    }, { headers: { 'Cache-Control': 'public, max-age=0', 'Netlify-CDN-Cache-Control': 'public, s-maxage=20, stale-while-revalidate=40' } });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
};
