import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sizeFor, fillPrice, decideExits, equityOf } from '../lib/paper.mjs';
import { chooseLeaders } from '../lib/leaders.mjs';
import { extractSells } from '../netlify/functions/helius-webhook.mjs';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const pos = (o = {}) => ({ opened_at: new Date(T0).toISOString(), entry_price: 1, qty: 100, remaining_qty: 100, peak_price: 1, tp1_done: false, tp2_done: false, last_price: 1, last_checked_at: new Date(T0).toISOString(), ...o });
const min = m => T0 + m * 6e4;

test('size scales with leader quality and is capped by pool liquidity', () => {
  assert.equal(sizeFor({ equity: 1000, hitRate: 0.4, liquidity: 1e6 }), 30);
  assert.equal(sizeFor({ equity: 1000, hitRate: 0.8, liquidity: 1e6 }), 45);   // capped at 1.5x
  assert.equal(sizeFor({ equity: 1000, hitRate: 0.1, liquidity: 1e6 }), 15);   // floored at 0.5x
  assert.equal(sizeFor({ equity: 1000, hitRate: 0.4, liquidity: 500 }), 10);   // 2% of $500
  assert.equal(sizeFor({ equity: 100, hitRate: 0.1, liquidity: 1e6 }), 0);     // below $5 minimum
});

test('fills are worse than market on both sides', () => {
  assert.ok(fillPrice('buy', 1, 30, 30000) > 1.01);
  assert.ok(fillPrice('sell', 1, 30, 30000) < 0.99);
});

test('stop loss sells everything', () => {
  const d = decideExits(pos(), 0.7, 50000, min(5));
  assert.equal(d.sells.length, 1); assert.equal(d.sells[0].qty, 100); assert.match(d.sells[0].reason, /stop loss/);
});

test('take profit 1 sells 40% and arms the trailing stop', () => {
  const d = decideExits(pos(), 1.7, 50000, min(5));
  assert.equal(d.sells.length, 1); assert.equal(d.sells[0].qty, 40); assert.equal(d.tp1, true); assert.equal(d.peak, 1.7);
  const d2 = decideExits(pos({ remaining_qty: 60, tp1_done: true, peak_price: 2 }), 1.39, 50000, min(10));
  assert.equal(d2.sells[0].qty, 60); assert.match(d2.sells[0].reason, /trailing/);
});

test('big jump takes both profits in one check', () => {
  const d = decideExits(pos(), 3, 50000, min(5));
  assert.deepEqual(d.sells.map(s => s.qty), [40, 30]);
});

test('gave-back trailing stop before TP1', () => {
  const d = decideExits(pos({ peak_price: 1.4 }), 1.04, 50000, min(5));
  assert.match(d.sells[0].reason, /gave back/);
  assert.equal(decideExits(pos({ peak_price: 1.4 }), 1.2, 50000, min(5)).sells.length, 0);
});

test('time stop and max hold', () => {
  assert.match(decideExits(pos(), 1.05, 50000, min(4 * 60 + 1)).sells[0].reason, /time stop/);
  assert.equal(decideExits(pos({ tp1_done: true, peak_price: 1.7, remaining_qty: 60 }), 1.65, 50000, min(5 * 60)).sells.length, 0);
  assert.match(decideExits(pos({ tp1_done: true, peak_price: 1.7, remaining_qty: 60 }), 1.65, 50000, min(24 * 60 + 1)).sells[0].reason, /max hold/);
});

test('rug: liquidity pulled or no market for 30 min = worth zero', () => {
  const d = decideExits(pos(), 0.9, 200, min(5));
  assert.equal(d.sells[0].price, 0); assert.match(d.sells[0].reason, /rug/);
  assert.equal(decideExits(pos(), null, null, min(10)).sells.length, 0);
  assert.equal(decideExits(pos(), null, null, min(31)).sells[0].price, 0);
});

test('equity = cash + open positions at last price', () => {
  assert.equal(equityOf({ cash: 900 }, [{ remaining_qty: 50, last_price: 2, entry_price: 1 }]), 1000);
});

test('leaders: strict picks first, fallback fills in, benched excluded, capped', () => {
  const s = [
    { wallet: 'a', tokens: 6, hit_rate: 0.5 }, { wallet: 'b', tokens: 3, hit_rate: 0.67 },
    { wallet: 'c', tokens: 8, hit_rate: 0.2 }, { wallet: 'd', tokens: 4, hit_rate: 0.5 }, { wallet: 'e', tokens: 9, hit_rate: 0.9 },
  ];
  assert.deepEqual(chooseLeaders(s, ['e']).map(x => x.wallet), ['b', 'a', 'd']);
  assert.equal(chooseLeaders(Array.from({ length: 40 }, (_, i) => ({ wallet: 'w' + i, tokens: 6, hit_rate: 0.5 })), []).length, 25);
});

test('sell detection: token out, SOL in', () => {
  const W = 'Leader1';
  const tx = { signature: 's', tokenTransfers: [{ fromUserAccount: W, toUserAccount: 'pool', mint: 'MEME', tokenAmount: 100 }], nativeTransfers: [{ fromUserAccount: 'pool', toUserAccount: W, amount: 1e9 }] };
  assert.deepEqual(extractSells([tx], new Set([W])), [{ signature: 's', wallet: W, mint: 'MEME' }]);
  const transfer = { signature: 't', tokenTransfers: [{ fromUserAccount: W, toUserAccount: 'friend', mint: 'MEME', tokenAmount: 100 }], nativeTransfers: [] };
  assert.deepEqual(extractSells([transfer], new Set([W])), []);
});
