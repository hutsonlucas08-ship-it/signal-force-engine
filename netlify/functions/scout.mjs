// Every 2 minutes: free wallet discovery from GeckoTerminal (see lib/scout.mjs).
import { runScout } from '../../lib/scout.mjs';
import { db } from '../../lib/db.mjs';

export const config = { schedule: '*/2 * * * *' };

export default async () => {
  try { await runScout(); }
  catch (e) { await db.log('error', { where: 'scout', msg: String(e.message || e) }); }
};
