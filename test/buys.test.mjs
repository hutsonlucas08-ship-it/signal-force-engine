import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractBuys } from '../netlify/functions/helius-webhook.mjs';

const W = 'WalletAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const MEME = 'MemeMintBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const WSOL = 'So11111111111111111111111111111111111111112';
const tracked = new Set([W]);

test('SOL -> token swap by a tracked wallet is a buy', () => {
  const tx = { signature: 's1', feePayer: W, timestamp: 1764540000,
    nativeTransfers: [{ fromUserAccount: W, toUserAccount: 'Pool', amount: 1_500_000_000 }],
    tokenTransfers: [{ fromUserAccount: 'Pool', toUserAccount: W, mint: MEME, tokenAmount: 12345 }] };
  const b = extractBuys([tx], tracked);
  assert.equal(b.length, 1);
  assert.equal(b[0].mint, MEME);
  assert.equal(b[0].sol_spent, 1.5);
});

test('wSOL token transfer counts as SOL spent', () => {
  const tx = { signature: 's2', feePayer: W, timestamp: 1,
    tokenTransfers: [{ fromUserAccount: W, toUserAccount: 'Pool', mint: WSOL, tokenAmount: 0.75 }, { fromUserAccount: 'Pool', toUserAccount: W, mint: MEME, tokenAmount: 9 }] };
  assert.equal(extractBuys([tx], tracked)[0].sol_spent, 0.75);
});

test('selling a token is not a buy', () => {
  const tx = { signature: 's3', feePayer: W, timestamp: 1,
    tokenTransfers: [{ fromUserAccount: W, toUserAccount: 'Pool', mint: MEME, tokenAmount: 9 }, { fromUserAccount: 'Pool', toUserAccount: W, mint: WSOL, tokenAmount: 1 }] };
  assert.equal(extractBuys([tx], tracked).length, 0);
});

test('airdrop with nothing paid is not a buy', () => {
  const tx = { signature: 's4', feePayer: 'Other', timestamp: 1,
    tokenTransfers: [{ fromUserAccount: 'Other', toUserAccount: W, mint: MEME, tokenAmount: 1000 }] };
  assert.equal(extractBuys([tx], tracked).length, 0);
});

test('untracked wallets and failed transactions are ignored', () => {
  const base = { signature: 's5', feePayer: 'Nobody', timestamp: 1,
    nativeTransfers: [{ fromUserAccount: 'Nobody', amount: 1e9 }],
    tokenTransfers: [{ fromUserAccount: 'Pool', toUserAccount: 'Nobody', mint: MEME, tokenAmount: 5 }] };
  assert.equal(extractBuys([base], tracked).length, 0);
  assert.equal(extractBuys([{ ...base, feePayer: W, transactionError: 'x' }], tracked).length, 0);
});
