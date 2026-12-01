import { test } from 'node:test';
import assert from 'node:assert/strict';
import { poolRow, firstBuyers, classify, readPrice, runScout, SCOUT_CONFIG } from '../lib/scout.mjs';

SCOUT_CONFIG.call_gap_ms = 0;
const tr = (wallet, kind, sec, usd = 10) => ({ attributes: { tx_from_address: wallet, kind, volume_in_usd: String(usd),
  block_timestamp: new Date(Date.parse('2026-11-30T12:00:00Z') + sec * 1000).toISOString() } });

test('firstBuyers: oldest first, one row per wallet, launch-window flag, sells ignored', () => {
  const trades = [tr('C', 'buy', 300, 5), tr('A', 'sell', 200), tr('B', 'buy', 60, 20), tr('A', 'buy', 5, 50), tr('X', 'buy', 0, 1), tr('B', 'buy', 400, 30)];
  const { buyers, tradeCount } = firstBuyers(trades);
  assert.equal(tradeCount, 6);
  assert.deepEqual(buyers.map(b => [b.wallet, b.rank, b.launch_window, b.usd]),
    [['X', 1, true, 1], ['A', 2, true, 50], ['B', 3, false, 50], ['C', 4, false, 5]]);
});

test('firstBuyers caps wallets per pool', () => {
  const trades = Array.from({ length: 200 }, (_, i) => tr('W' + i, 'buy', 60 + i));
  assert.equal(firstBuyers(trades).buyers.length, SCOUT_CONFIG.max_buyers_per_pool);
});

test('classify: pump, flat, rug', () => {
  assert.equal(classify(1, 2.5, 50000), 'pump');
  assert.equal(classify(1, 1.2, 50000), 'flat');
  assert.equal(classify(1, 0.05, 50000), 'rug');
  assert.equal(classify(1, 3, 500), 'rug');
  assert.equal(classify(1, null, null), 'rug');
});

test('poolRow reads GeckoTerminal pool', () => {
  assert.deepEqual(poolRow({ attributes: { address: 'P1', name: 'DOG / SOL', pool_created_at: '2026-11-30T11:00:00Z' },
    relationships: { base_token: { data: { id: 'solana_M1' } }, dex: { data: { id: 'pumpswap' } } } }),
    { pool: 'P1', mint: 'M1', symbol: 'DOG', dex: 'pumpswap', created_at: '2026-11-30T11:00:00Z' });
});

test('runScout: notes new pools, reads due pools, labels 24h-old pools, stays within 6 API calls', async () => {
  process.env.SUPABASE_URL = 'https://x.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'sb_secret_x';
  const now = Date.parse('2026-11-30T12:30:30Z');
  const db = { gt_pools: [
      { pool: 'DUE', status: 'new', created_at: '2026-11-30T12:10:00Z' },
      { pool: 'OLD', status: 'read', price_at_read: 1, trades_read_at: '2026-11-29T12:00:00Z' },
      { pool: 'OLD2', status: 'read', price_at_read: null, trades_read_at: '2026-11-29T12:01:00Z' }],
    gt_buys: [], events: [], rpc: [] };
  let geckoCalls = 0;
  const json = v => ({ ok: true, status: 200, text: async () => JSON.stringify(v), json: async () => v });
  global.fetch = async (url, o = {}) => {
    const u = decodeURIComponent(String(url));
    if (u.includes('geckoterminal')) {
      geckoCalls++;
      if (u.includes('/new_pools')) return json({ data: [{ attributes: { address: 'NEWP', name: 'NEW / SOL', pool_created_at: '2026-11-30T12:29:00Z' },
        relationships: { base_token: { data: { id: 'solana_NM' } } } }] });
      if (u.includes('/trades')) return json({ data: [tr('A', 'buy', 0), tr('B', 'buy', 120), tr('C', 'buy', 240)] });
    }
    if (u.includes('dexscreener')) return json({ pairs: [
      { pairAddress: 'DUE', dexId: 'pumpswap', priceUsd: '0.5', liquidity: { usd: 30000 } },
      { pairAddress: 'OLD', dexId: 'pumpswap', priceUsd: '3', liquidity: { usd: 90000 }, priceChange: { h24: 50 } },
      { pairAddress: 'OLD2', dexId: 'pumpfun', priceUsd: '0.9', marketCap: 5000, priceChange: { h24: 200 } }] });
    const [, path, q = ''] = u.match(/\/rest\/v1\/([^?]+)\??(.*)$/);
    const method = o.method || 'GET';
    if (path.startsWith('rpc/')) { db.rpc.push([path.slice(4), JSON.parse(o.body)]); return json(1); }
    if (method === 'GET') {
      let rows = db[path];
      if (q.includes('status=eq.new')) rows = rows.filter(r => r.status === 'new' && Date.parse(r.created_at) <= now - 15 * 6e4);
      if (q.includes('status=eq.read')) rows = rows.filter(r => r.status === 'read' && Date.parse(r.trades_read_at) <= now - 864e5);
      return json(rows);
    }
    if (method === 'POST') { const body = [].concat(JSON.parse(o.body)); db[path].push(...body); return json(body); }
    if (method === 'PATCH') {
      const m = q.match(/pool=eq\.([^&]+)/);
      if (m) Object.assign(db.gt_pools.find(r => r.pool === m[1]), JSON.parse(o.body));
      return json(null);
    }
  };
  const s = await runScout(now);
  assert.deepEqual(s, { new_pools: 1, read: 1, buyers: 3, labeled: 2 });
  assert.ok(geckoCalls <= 6, `gecko calls ${geckoCalls}`);
  const due = db.gt_pools.find(r => r.pool === 'DUE');
  assert.equal(due.status, 'read'); assert.equal(due.buyers, 3); assert.equal(due.price_at_read, 0.5);
  assert.deepEqual(db.gt_buys.map(b => [b.pool, b.wallet, b.launch_window]), [['DUE', 'A', true], ['DUE', 'B', false], ['DUE', 'C', false]]);
  assert.deepEqual(db.rpc[0], ['label_pool', { p_pool: 'OLD', p_outcome: 'pump', p_price: 3, p_reserve: 90000 }]);
  // no stored read price: rebuilt from the 24h change (0.9 / 3 = 0.3), so +200% counts as a pump
  assert.deepEqual(db.rpc[1], ['label_pool', { p_pool: 'OLD2', p_outcome: 'pump', p_price: 0.9, p_reserve: 5000 }]);
});

test('runScout: a GeckoTerminal 429 stops API calls but keeps what was already saved', async () => {
  const now = Date.parse('2026-11-30T12:30:30Z');
  const db = { gt_pools: [{ pool: 'A1', status: 'new', created_at: '2026-11-30T12:00:00Z' }, { pool: 'A2', status: 'new', created_at: '2026-11-30T12:01:00Z' }], gt_buys: [], events: [] };
  let trades = 0;
  const json = (v, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(v), json: async () => v });
  global.fetch = async (url, o = {}) => {
    const u = decodeURIComponent(String(url));
    if (u.includes('dexscreener')) return json({ pairs: [] });
    if (u.includes('geckoterminal')) {
      if (u.includes('/new_pools')) return json({ data: [] });
      if (u.includes('/trades')) return ++trades === 1 ? json({ data: [tr('A', 'buy', 30)] }) : json({}, 429);
      return json({}, 429);
    }
    const [, path, q = ''] = u.match(/\/rest\/v1\/([^?]+)\??(.*)$/);
    if ((o.method || 'GET') === 'GET') return json(q.includes('status=eq.new') ? db.gt_pools.filter(r => r.status === 'new') : []);
    if (o.method === 'POST') { const b = [].concat(JSON.parse(o.body)); (db[path] ||= []).push(...b); return json(b); }
    const m = q.match(/pool=eq\.([^&]+)/); if (m) Object.assign(db.gt_pools.find(r => r.pool === m[1]), JSON.parse(o.body));
    return json(null);
  };
  const s = await runScout(now);
  assert.equal(s.rate_limited, true);
  assert.equal(s.read, 1);
  assert.equal(db.gt_pools[0].status, 'read');
  assert.equal(db.gt_pools[1].status, 'new');   // left for the next run, not lost
  assert.equal(db.gt_buys.length, 1);
});

test('readPrice rebuilds the read-time price from the 24h change', () => {
  assert.equal(readPrice(2, { price: 1, h24: 0 }), 2);
  assert.equal(readPrice(null, { price: 1, h24: -50 }), 2);
  assert.equal(readPrice(null, { price: 1, h24: null }), null);
  assert.equal(readPrice(null, null), null);
});
