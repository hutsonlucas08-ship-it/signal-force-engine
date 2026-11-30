// Runs the price check on Netlify's scheduler.
import { runPriceCheck } from '../../lib/pricecheck.mjs';
import { db } from '../../lib/db.mjs';

export const config = { schedule: '*/5 * * * *' };

export default async () => {
  try { await runPriceCheck(); }
  catch (e) { await db.log('error', { where: 'price_check_scheduled', msg: String(e.message || e) }); }
};
