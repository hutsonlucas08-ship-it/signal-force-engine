// Scout: free, high-volume wallet discovery (no Helius credits).
// Every 2 minutes: note new Solana pools and read their first trades (GeckoTerminal), and label pools
// 24h after they were read. Prices and labels come from DexScreener, so GeckoTerminal rate limits
// (shared Netlify IPs get 429s) can never stall the scoring.
import { db } from './db.mjs';
import { BASE_MINTS } from './market.mjs';

export const SCOUT_CONFIG = {
  pools_per_run: 4,          // pools whose first trades are read each run (~120/hour)
  read_min_age_min: 15,      // let the first buyers arrive
  read_max_age_min: 90,      // older than this and the 300 latest trades may no longer be the first ones
  label_after_hours: 24,
  label_batch: 30,           // DexScreener takes up to 30 pairs per call
  pump_multiple: 2,          // price at 24h >= 2x price when read -> pump
  rug_price_multiple: 0.1,   // price at 24h <= 0.1x -> rug
  rug_reserve_usd: 1000,     // or liquidity under this -> rug
  launch_window_sec: 10,     // buys this close to the first trade are snipers/bundles: not scored
  max_buyers_per_pool: 150,
  call_gap_ms: 1500,
};

class RateLimited extends Error {}

const GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function gecko(path) {
  const res = await fetch(`${GT}${path}`, { headers: { accept: 'application/json' } });
  if (res.status === 429) throw new RateLimited('GeckoTerminal rate limited');
  if (!res.ok) throw new Error(`GeckoTerminal ${path.split('?')[0]} ${res.status}`);
  return (await res.json())?.data ?? [];
}

// Current price and liquidity of up to 30 pools from DexScreener (pool address = pair address on Solana).
export async function dexByPool(pools) {
  if (!pools.length) return new Map();
  const res = await fetch(`https://api.dexscreener.com/latest/dex/pairs/solana/${pools.join(',')}`);
  if (!res.ok) throw new Error(`DexScreener pairs ${res.status}`);
  const pairs = (await res.json())?.pairs ?? [];
  return new Map(pairs.map(p => [p.pairAddress, {
    price: p.priceUsd ? Number(p.priceUsd) : null,
    // pump.fun bonding-curve pairs report no liquidity; their market cap is the comparable number
    reserve: p.liquidity?.usd ?? (p.dexId === 'pumpfun' ? p.marketCap ?? null : null),
    h24: p.priceChange?.h24 ?? null,
  }]));
}

export function poolRow(p) {
  const a = p?.attributes ?? {};
  const base = p?.relationships?.base_token?.data?.id ?? '';
  return {
    pool: a.address ?? null,
    mint: base.startsWith('solana_') ? base.slice(7) : null,
    symbol: (a.name ?? '').split(' / ')[0] || null,
    dex: p?.relationships?.dex?.data?.id ?? null,
    created_at: a.pool_created_at ?? null,
  };
}

// First buy per wallet from a pool's trades (GeckoTerminal returns newest first, up to 300).
export function firstBuyers(trades, c = SCOUT_CONFIG) {
  const rows = (trades ?? []).map(t => t?.attributes ?? {}).filter(a => a.block_timestamp)
    .sort((x, y) => Date.parse(x.block_timestamp) - Date.parse(y.block_timestamp));
  if (!rows.length) return { buyers: [], tradeCount: 0 };
  const t0 = Date.parse(rows[0].block_timestamp);
  const seen = new Map();
  for (const a of rows) {
    if (a.kind !== 'buy' || !a.tx_from_address) continue;
    const w = a.tx_from_address;
    const usd = Number(a.volume_in_usd ?? 0);
    if (seen.has(w)) { seen.get(w).usd += usd; continue; }
    if (seen.size >= c.max_buyers_per_pool) continue;
    const at = Date.parse(a.block_timestamp);
    seen.set(w, { wallet: w, rank: seen.size + 1, first_buy_at: new Date(at).toISOString(), usd,
      launch_window: (at - t0) / 1000 <= c.launch_window_sec });
  }
  return { buyers: [...seen.values()].map(b => ({ ...b, usd: Number(b.usd.toFixed(2)) })), tradeCount: rows.length };
}

// When the read-time price is missing, DexScreener's 24h change gives it back: the label runs 24h after the read.
export function readPrice(stored, now) {
  if (stored) return stored;
  if (!now?.price || now.h24 == null || now.h24 <= -100) return null;
  return now.price / (1 + now.h24 / 100);
}

export function classify(priceAtRead, price24, reserve24, c = SCOUT_CONFIG) {
  if (price24 == null || reserve24 == null || reserve24 < c.rug_reserve_usd) return 'rug';
  if (!priceAtRead) return 'flat';
  if (price24 <= priceAtRead * c.rug_price_multiple) return 'rug';
  if (price24 >= priceAtRead * c.pump_multiple) return 'pump';
  return 'flat';
}

export async function runScout(now = Date.now()) {
  const c = SCOUT_CONFIG;
  const iso = ms => new Date(ms).toISOString();
  const s = { new_pools: 0, read: 0, buyers: 0, labeled: 0 };
  // A 429 from GeckoTerminal ends this run's API calls early but keeps everything already saved.
  const call = async path => { if (s.rate_limited) return null; try { return await gecko(path); } catch (e) { if (e instanceof RateLimited) { s.rate_limited = true; return null; } throw e; } };

  // 0. Label pools read 24h ago (DexScreener, so a GeckoTerminal 429 can't block it).
  const toLabel = await db.select('gt_pools',
    `select=pool,price_at_read&status=eq.read&trades_read_at=lte.${iso(now - c.label_after_hours * 3.6e6)}&order=trades_read_at.asc&limit=${c.label_batch}`);
  if (toLabel.length) {
    const info = await dexByPool(toLabel.map(p => p.pool)).catch(e => { s.label_error = e.message; return null; });
    if (info) for (const p of toLabel) {
      const d = info.get(p.pool);
      const price = d?.price ?? null, reserve = d?.reserve ?? null;
      const outcome = classify(readPrice(p.price_at_read == null ? null : Number(p.price_at_read), d), price, reserve);
      await db.rpc('label_pool', { p_pool: p.pool, p_outcome: outcome, p_price: price, p_reserve: reserve });
      s.labeled++;
    }
  }

  // 1. Note the newest pools.
  const fresh = ((await call('/new_pools?page=1')) ?? []).map(poolRow)
    .filter(p => p.pool && p.mint && !BASE_MINTS.has(p.mint) && p.created_at);
  if (fresh.length) {
    const ins = await db.insert('gt_pools', fresh, { ignoreDuplicates: true, onConflict: 'pool' });
    s.new_pools = ins?.length ?? 0;
  }
  await db.update('gt_pools', `status=eq.new&created_at=lt.${iso(now - c.read_max_age_min * 6e4)}`, { status: 'missed' });

  // 2. Pools to read now.
  const toRead = await db.select('gt_pools',
    `select=pool&status=eq.new&created_at=lte.${iso(now - c.read_min_age_min * 6e4)}&order=created_at.asc&limit=${c.pools_per_run}`);
  for (const p of toRead) {
    await sleep(c.call_gap_ms);
    const trades = await call(`/pools/${p.pool}/trades`);
    if (trades === null) break;
    const { buyers, tradeCount } = firstBuyers(trades);
    if (buyers.length) {
      await db.insert('gt_buys', buyers.map(b => ({ pool: p.pool, ...b })), { ignoreDuplicates: true, onConflict: 'pool,wallet' });
    }
    await db.update('gt_pools', `pool=eq.${p.pool}`, { status: 'read', trades_read_at: iso(now), trades_count: tradeCount, buyers: buyers.length });
    s.read++; s.buyers += buyers.length;
  }

  // 3. Price at read time for the pools just read (DexScreener).
  const readNow = toRead.slice(0, s.read);
  if (readNow.length) {
    const info = await dexByPool(readNow.map(p => p.pool)).catch(() => null);
    if (info) for (const p of readNow) {
      const d = info.get(p.pool);
      if (d) await db.update('gt_pools', `pool=eq.${p.pool}`, { price_at_read: d.price, reserve_at_read: d.reserve });
    }
  }

  if (new Date(now).getUTCMinutes() < 2) await db.rpc('prune_scout');
  await db.log('scout', s);
  return s;
}
