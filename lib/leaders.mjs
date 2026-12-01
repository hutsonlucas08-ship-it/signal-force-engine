// Picks the wallets to copy (from the scout's scores), benches the ones that lose money when copied,
// and keeps the Helius webhook watching exactly those wallets.
import { db } from './db.mjs';

export const LEADER_CONFIG = {
  max_leaders: 25,            // caps Helius credits: each leader transaction = 1 webhook credit
  min_tokens: 5, min_hit_rate: 0.30,
  fallback_min_tokens: 3, fallback_min_hit_rate: 0.34,   // used until enough wallets have 5 scored tokens
  bench_after_copies: 5,      // after 5 copied trades...
  bench_if_pnl_below: 0,      // ...a leader that lost us money is benched
  bench_days: 7,
  // A fresh, never-used address keeps the webhook valid (and silent) while there are no leaders yet.
  placeholder_address: '2RnUMRqBLRcuYxVfoJicXeFs4MEvDpRgC8HiuP5VWgMj',
};

export function chooseLeaders(scores, benched, c = LEADER_CONFIG) {
  const bench = new Set(benched);
  const ok = (min_t, min_h) => scores.filter(s => s.tokens >= min_t && s.hit_rate >= min_h && !bench.has(s.wallet));
  let picks = ok(c.min_tokens, c.min_hit_rate);
  if (picks.length < 5) picks = [...picks, ...ok(c.fallback_min_tokens, c.fallback_min_hit_rate).filter(s => !picks.some(p => p.wallet === s.wallet))];
  return picks.sort((a, b) => b.hit_rate - a.hit_rate || b.tokens - a.tokens).slice(0, c.max_leaders);
}

const HELIUS = 'https://mainnet.helius-rpc.com/v0/webhooks';

async function helius(method, path, body) {
  const res = await fetch(`${HELIUS}${path}?api-key=${process.env.HELIUS_API_KEY}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Helius webhooks ${method} ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function getConfig(key) { return (await db.select('app_config', `select=value&key=eq.${key}`))[0]?.value ?? null; }

export async function syncWebhook(addresses) {
  const site = process.env.URL || 'https://signal-force-engine.netlify.app';
  const body = {
    webhookURL: `${site}/api/helius`,
    transactionTypes: ['ANY'],
    accountAddresses: addresses.length ? addresses : [LEADER_CONFIG.placeholder_address],
    webhookType: 'enhanced',
    authHeader: process.env.HELIUS_WEBHOOK_SECRET,
  };
  const key = [...body.accountAddresses].sort().join(',');
  const saved = await getConfig('helius_webhook');
  if (saved?.id && saved.key === key) return { unchanged: true, id: saved.id };
  let id = saved?.id;
  if (!id) {
    const all = await helius('GET', '');
    id = (all ?? []).find(w => w.webhookURL === body.webhookURL)?.webhookID;
  }
  const send = b => id ? helius('PUT', `/${id}`, b) : helius('POST', '', b);
  let r;
  try { r = await send(body); }
  catch (e) {   // if 'ANY' is rejected, fall back to the swap types memecoin buys/sells show up as
    if (!/ 400/.test(e.message)) throw e;
    r = await send({ ...body, transactionTypes: ['SWAP', 'BUY', 'SELL', 'TRANSFER'] });
  }
  id = id ?? r?.webhookID;
  await db.update('app_config', 'key=eq.helius_webhook', { value: { id, key } });
  if (!saved) await db.insert('app_config', [{ key: 'helius_webhook', value: { id, key } }], { ignoreDuplicates: true, onConflict: 'key' });
  return { id, watching: body.accountAddresses.length };
}

export async function syncLeaders(now = Date.now(), c = LEADER_CONFIG) {
  const iso = ms => new Date(ms).toISOString();
  const current = await db.select('leaders', 'select=*');

  // Bench leaders that lost money when copied; un-bench after the cooling-off period.
  for (const l of current) {
    if (l.active && l.copied >= c.bench_after_copies && Number(l.paper_pnl) < c.bench_if_pnl_below) {
      await db.update('leaders', `wallet=eq.${l.wallet}`, { active: false, benched_at: iso(now), bench_reason: `lost $${(-l.paper_pnl).toFixed(2)} over ${l.copied} copied trades` });
      l.active = false; l.benched_at = iso(now);
    }
  }
  const benched = current.filter(l => l.benched_at && Date.parse(l.benched_at) > now - c.bench_days * 864e5).map(l => l.wallet);

  const scores = await db.select('wallet_scores', 'select=wallet,tokens,hit_rate&order=hit_rate.desc,tokens.desc&limit=500');
  const picks = chooseLeaders(scores.map(s => ({ ...s, hit_rate: Number(s.hit_rate) })), benched, c);
  const pickSet = new Set(picks.map(p => p.wallet));

  if (picks.length) {
    await db.insert('leaders', picks.map(p => ({ wallet: p.wallet, hit_rate: p.hit_rate, tokens: p.tokens, active: true })), { ignoreDuplicates: true, onConflict: 'wallet' });
    for (const p of picks) await db.update('leaders', `wallet=eq.${p.wallet}`, { hit_rate: p.hit_rate, tokens: p.tokens, active: true });
  }
  for (const l of current) if (l.active && !pickSet.has(l.wallet)) await db.update('leaders', `wallet=eq.${l.wallet}`, { active: false });

  // The webhook receiver only listens to active wallets in the wallets table.
  await db.update('wallets', 'source=eq.leader', { active: false });
  if (picks.length) {
    await db.insert('wallets', picks.map(p => ({ address: p.wallet, label: `leader ${Math.round(p.hit_rate * 100)}%`, source: 'leader', active: true })), { ignoreDuplicates: true, onConflict: 'address' });
    for (const p of picks) await db.update('wallets', `address=eq.${p.wallet}`, { active: true, source: 'leader' });
  }

  // Keep watching any wallets added by hand too (capped, to protect Helius credits).
  const manual = (await db.select('wallets', 'select=address&active=eq.true&source=neq.leader&limit=25')).map(w => w.address);
  const hook = await syncWebhook([...new Set([...picks.map(p => p.wallet), ...manual])]);
  const s = { leaders: picks.length, benched: benched.length, webhook: hook };
  await db.log('leaders', s);
  return s;
}
