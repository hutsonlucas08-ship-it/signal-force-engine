// Live 1-minute candles for the 6 busiest new tokens the scout is studying (real data from GeckoTerminal).
// Cached 5 minutes at Netlify's CDN so the free GeckoTerminal rate limit is never at risk.
import { db } from '../../lib/db.mjs';

export const config = { path: '/api/charts' };

const GT = 'https://api.geckoterminal.com/api/v2/networks/solana';

export default async () => {
  try {
    const since = new Date(Date.now() - 6 * 3.6e6).toISOString();
    const pools = await db.select('gt_pools',
      `select=pool,mint,symbol,dex,created_at,buyers&status=in.(read,labeled)&trades_read_at=gt.${since}&order=buyers.desc.nullslast&limit=6`);
    const charts = [];
    for (const p of pools) {
      try {
        const r = await fetch(`${GT}/pools/${p.pool}/ohlcv/minute?aggregate=1&limit=90`, { headers: { accept: 'application/json' } });
        if (!r.ok) { charts.push({ ...p, candles: [] }); continue; }
        const list = (await r.json())?.data?.attributes?.ohlcv_list ?? [];
        charts.push({ ...p, candles: list.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })).reverse() });
      } catch { charts.push({ ...p, candles: [] }); }
      await new Promise(r => setTimeout(r, 300));
    }
    return Response.json({ generated_at: new Date().toISOString(), charts },
      { headers: { 'Cache-Control': 'public, max-age=0', 'Netlify-CDN-Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' } });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
};
