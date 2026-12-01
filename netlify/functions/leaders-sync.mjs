// Hourly: pick the wallets to copy from the scout's scores, bench losers, point the Helius webhook at them.
import { syncLeaders } from '../../lib/leaders.mjs';
import { db } from '../../lib/db.mjs';

export const config = { schedule: '7 * * * *' };

export default async () => {
  try { await syncLeaders(); }
  catch (e) { await db.log('error', { where: 'leaders-sync', msg: String(e.message || e) }); }
};
