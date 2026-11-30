import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audit } from '../lib/auditor.mjs';

process.env.HELIUS_API_KEY = 'test';
const WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'; // on-curve
const PDA = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';    // off-curve program-owned (Raydium authority)
function mockRpc({ mintAuthority = null, freezeAuthority = null, holders }) {
  global.fetch = async (url, opts) => {
    const { method } = JSON.parse(opts.body);
    const r = v => ({ json: async () => ({ result: v }) });
    if (method === 'getAccountInfo') return r({ value: { data: { parsed: { info: { decimals: 0, supply: '1000', mintAuthority, freezeAuthority } } } } });
    if (method === 'getTokenLargestAccounts') return r({ value: holders.map((h, i) => ({ address: 'acct' + i, uiAmount: h.amt })) });
    if (method === 'getMultipleAccounts') return r({ value: holders.map(h => ({ data: { parsed: { info: { owner: h.owner } } } })) });
  };
}
const now = Date.now();
const goodPair = { liquidity: { usd: 50000 }, pairCreatedAt: now - 2 * 3.6e6 };

test('clean token passes; pool-owned balance is excluded from top 10', async () => {
  mockRpc({ holders: [{ owner: PDA, amt: 800 }, { owner: WALLET, amt: 100 }] });
  const a = await audit('m', goodPair, now);
  assert.equal(a.verdict, 'PASS', a.kill_reasons.join());
  assert.equal(a.checks.A3.top10_pct, 10);
});

test('low liquidity, old pool, concentrated holders, active authorities all kill', async () => {
  mockRpc({ mintAuthority: 'X', freezeAuthority: 'Y', holders: [{ owner: WALLET, amt: 600 }] });
  const a = await audit('m', { liquidity: { usd: 5000 }, pairCreatedAt: now - 10 * 3.6e6 }, now);
  assert.equal(a.verdict, 'KILL');
  const codes = a.kill_reasons.map(k => k.split(' ')[0]);
  assert.deepEqual(codes, ['A1', 'A2', 'A3', 'A5', 'A5']);
});

test('missing pool data kills', async () => {
  mockRpc({ holders: [] });
  const a = await audit('m', undefined, now);
  assert.equal(a.verdict, 'KILL');
});
