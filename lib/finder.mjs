// Wallet finder: studies the earliest buyers of tokens that pumped ("winners") and of random
// new tokens ("controls"), so wallets that are early on winners but not on everything stand out.
// Uses only free data: GeckoTerminal pools and standard Helius RPC calls (1 credit each).
import { db } from './db.mjs';
import { BASE_MINTS, isOnCurve } from './market.mjs';

export const FINDER_CONFIG = {
  winners_per_day: 12,
  controls_per_day: 12,
  winner_max_age_hours: 72,
  winner_min_gain_h24_pct: 300,
  winner_min_gain_h6_pct: 200,
  winner_min_reserve_usd: 20000,
  control_delay_minutes: 60,   // let a new token's first buyers happen before we read them
  max_pages: 80,               // 1,000 signatures per page; tokens busier than this are skipped
  oldest_to_read: 150,         // earliest transactions read per token
  buyers_per_token: 50,        // stop after this many distinct early buyers
  run_budget_ms: 20000,        // Netlify scheduled functions stop at 30s
};

const GT = 'https://api.geckoterminal.com/api/v2/networks/solana';

async function gecko(path) {
  const res = await fetch(`${GT}${path}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`GeckoTerminal ${path} ${res.status}`);
  return (await res.json())?.data ?? [];
}

export function poolInfo(p) {
  const a = p?.attributes ?? {};
  const baseId = p?.relationships?.base_token?.data?.id ?? '';
  const mint = baseId.startsWith('solana_') ? baseId.slice(7) : null;
  const pc = a.price_change_percentage ?? {};
  return {
    mint,
    pool_address: a.address ?? null,
    symbol: (a.name ?? '').split(' / ')[0] || null,
    dex: p?.relationships?.dex?.data?.id ?? null,
    gain_h24_pct: pc.h24 != null ? Number(pc.h24) : null,
    gain_h6_pct: pc.h6 != null ? Number(pc.h6) : null,
    reserve_usd: a.reserve_in_usd != null ? Number(a.reserve_in_usd) : null,
    pool_created_at: a.pool_created_at ?? null,
  };
}

export function isWinner(info, now = Date.now(), c = FINDER_CONFIG) {
  if (!info.mint || BASE_MINTS.has(info.mint) || !info.pool_created_at) return false;
  const ageH = (now - Date.parse(info.pool_created_at)) / 3.6e6;
  if (!(ageH >= 0 && ageH <= c.winner_max_age_hours)) return false;
  if ((info.reserve_usd ?? 0) < c.winner_min_reserve_usd) return false;
  return (info.gain_h24_pct ?? 0) >= c.winner_min_gain_h24_pct || (info.gain_h6_pct ?? 0) >= c.winner_min_gain_h6_pct;
}

// Hourly: queue new winners and one control token, within the daily caps.
export async function discover(now = Date.now()) {
  const c = FINDER_CONFIG;
  const since = new Date(now - 864e5).toISOString();
  const recent = await db.select('finder_tokens', `select=kind&discovered_at=gt.${since}`);
  let winnersLeft = c.winners_per_day - recent.filter(r => r.kind === 'winner').length;
  let controlsLeft = c.controls_per_day - recent.filter(r => r.kind === 'control').length;
  const summary = { winners_queued: 0, controls_queued: 0 };

  const known = async mints => {
    if (!mints.length) return new Set();
    const rows = await db.select('finder_tokens', `select=mint&mint=in.(${mints.join(',')})`);
    return new Set(rows.map(r => r.mint));
  };

  if (winnersLeft > 0) {
    const pools = [...await gecko('/trending_pools?page=1'), ...await gecko('/trending_pools?page=2')].map(poolInfo);
    const winners = [];
    const seen = new Set();
    for (const p of pools) if (isWinner(p, now) && !seen.has(p.mint)) { seen.add(p.mint); winners.push(p); }
    const already = await known(winners.map(w => w.mint));
    const fresh = winners.filter(w => !already.has(w.mint)).slice(0, winnersLeft);
    if (fresh.length) {
      await db.insert('finder_tokens', fresh.map(w => ({ ...strip(w), kind: 'winner' })), { ignoreDuplicates: true, onConflict: 'mint' });
      summary.winners_queued = fresh.length;
    }
  }

  if (controlsLeft > 0) {
    const pools = (await gecko('/new_pools?page=1')).map(poolInfo).filter(p => p.mint && !BASE_MINTS.has(p.mint));
    const already = await known(pools.map(p => p.mint));
    const choices = pools.filter(p => !already.has(p.mint));
    if (choices.length) {
      const pick = choices[Math.floor(Math.random() * choices.length)];
      await db.insert('finder_tokens', [{ ...strip(pick), kind: 'control',
        process_after: new Date(now + c.control_delay_minutes * 6e4).toISOString() }], { ignoreDuplicates: true, onConflict: 'mint' });
      summary.controls_queued = 1;
    }
  }
  await db.log('finder_discover', summary);
  return summary;
}

function strip(p) {
  const { gain_h6_pct, ...rest } = p;
  return rest;
}

async function rpc(method, params) {
  const key = process.env.HELIUS_API_KEY;
  if (!key) throw new Error('HELIUS_API_KEY is not set');
  const res = await fetch(`https://mainnet.helius-rpc.com/?api-key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (res.status === 429) throw new Error('RPC rate limited');
  const j = await res.json();
  if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
  return j.result;
}

// Who bought `mint` in this transaction: signers whose balance of the token went up.
// Returns { feePayer, buyers: [wallet] }.
export function buyersInTx(tx, mint) {
  if (!tx || tx.meta?.err) return { feePayer: null, buyers: [] };
  const keys = tx.transaction?.message?.accountKeys ?? [];
  const pubkey = k => (typeof k === 'string' ? k : k?.pubkey);
  const signers = new Set(keys.filter(k => typeof k === 'object' && k.signer).map(pubkey));
  const feePayer = keys.length ? pubkey(keys[0]) : null;
  const amount = list => {
    const m = new Map();
    for (const b of list ?? []) {
      if (b.mint !== mint || !b.owner) continue;
      m.set(b.owner, (m.get(b.owner) || 0) + Number(b.uiTokenAmount?.uiAmount ?? 0));
    }
    return m;
  };
  const pre = amount(tx.meta?.preTokenBalances);
  const post = amount(tx.meta?.postTokenBalances);
  const buyers = [];
  for (const [owner, after] of post) {
    if (after > (pre.get(owner) || 0) && signers.has(owner) && isOnCurve(owner)) buyers.push(owner);
  }
  return { feePayer, buyers };
}

// Every 5 minutes: move one token forward (page back to its first transactions, then read them).
export async function processNext(now = Date.now()) {
  const c = FINDER_CONFIG;
  const started = Date.now();
  const timeLeft = () => c.run_budget_ms - (Date.now() - started);

  let [t] = await db.select('finder_tokens', 'select=*&status=in.(paging,fetching)&order=updated_at.asc&limit=1');
  if (!t) [t] = await db.select('finder_tokens', `select=*&status=eq.queued&process_after=lte.${new Date(now).toISOString()}&order=discovered_at.asc&limit=1`);
  if (!t) return { idle: true };

  const save = patch => db.update('finder_tokens', `mint=eq.${t.mint}`, { ...patch, updated_at: new Date().toISOString() });

  try {
    // Stage 1: page backwards through the token's history until we reach its first transaction.
    if (t.status === 'queued' || t.status === 'paging') {
      let cursor = t.cursor_before;
      let pages = t.pages;
      let tail = t.tail ?? [];
      let reachedStart = false;
      while (timeLeft() > 4000) {
        const opts = { limit: 1000, ...(cursor ? { before: cursor } : {}) };
        const page = await rpc('getSignaturesForAddress', [t.mint, opts]);
        pages++;
        if (page.length) {
          cursor = page[page.length - 1].signature;
          tail = [...tail, ...page.map(s => ({ s: s.signature, slot: s.slot, t: s.blockTime, e: !!s.err }))].slice(-400);
        }
        if (page.length < 1000) { reachedStart = true; break; }
        if (pages >= c.max_pages) break;
      }
      if (reachedStart) {
        const oldest = [...tail].reverse().slice(0, c.oldest_to_read);
        await save({ status: 'fetching', pages, cursor_before: cursor, tail: [], oldest, fetch_index: 0 });
        t = { ...t, status: 'fetching', oldest, fetch_index: 0 };
      } else if (pages >= c.max_pages) {
        await save({ status: 'skipped', pages, tail: [], note: `more than ${c.max_pages * 1000} transactions` });
        return { mint: t.mint, skipped: true };
      } else {
        await save({ status: 'paging', pages, cursor_before: cursor, tail });
        return { mint: t.mint, paging: pages };
      }
    }

    // Stage 2: read the earliest transactions and record who bought.
    if (t.status === 'fetching') {
      const oldest = t.oldest ?? [];
      let i = t.fetch_index;
      let creator = t.creator;
      let creationSlot = t.creation_slot;
      let found = t.buyers_found;
      const rows = [];
      while (i < oldest.length && found + rows.length < c.buyers_per_token && timeLeft() > 2500) {
        const batch = oldest.slice(i, i + 5);
        const txs = await Promise.all(batch.map(s => s.e ? null :
          rpc('getTransaction', [s.s, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]).catch(() => null)));
        batch.forEach((s, k) => {
          const tx = txs[k];
          if (!tx) return;
          const { feePayer, buyers } = buyersInTx(tx, t.mint);
          if (!creator && feePayer) { creator = feePayer; creationSlot = s.slot; }
          for (const w of buyers) {
            if (w === creator || rows.some(r => r.wallet === w)) continue;
            rows.push({ mint: t.mint, wallet: w, rank: found + rows.length + 1, slot: s.slot,
              block_time: s.t ? new Date(s.t * 1000).toISOString() : null,
              bundled: creationSlot != null && s.slot === creationSlot, signature: s.s });
          }
        });
        i += batch.length;
        await new Promise(r => setTimeout(r, 550)); // stay under the free plan's 10 requests/second
      }
      if (rows.length) {
        const saved = await db.insert('early_buys', rows, { ignoreDuplicates: true, onConflict: 'mint,wallet' });
        found += saved?.length ?? 0;
      }
      const finished = i >= oldest.length || found >= c.buyers_per_token;
      await save({ status: finished ? 'done' : 'fetching', fetch_index: i, creator, creation_slot: creationSlot,
        buyers_found: found, ...(finished ? { oldest: null } : {}) });
      return { mint: t.mint, read: i, buyers: found, done: finished };
    }
    return { mint: t.mint, status: t.status };
  } catch (e) {
    const msg = String(e.message || e);
    if (/rate limited|fetch failed|timeout/i.test(msg)) { // temporary: leave it for the next run
      await db.log('error', { where: 'finder_process', mint: t.mint, msg, retry: true });
      return { mint: t.mint, retry: true };
    }
    await save({ status: 'error', note: msg.slice(0, 300) });
    await db.log('error', { where: 'finder_process', mint: t.mint, msg: String(e.message || e) });
    return { mint: t.mint, error: true };
  }
}
