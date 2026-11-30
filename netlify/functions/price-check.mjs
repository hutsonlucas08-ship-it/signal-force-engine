// Same price check, callable by an external scheduler with the CRON_SECRET header.
import { runPriceCheck } from '../../lib/pricecheck.mjs';
import { db } from '../../lib/db.mjs';

export const config = { path: '/api/price-check' };

export default async (req) => {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get('x-cron-secret') || new URL(req.url).searchParams.get('key');
  if (!secret || given !== secret) return new Response('unauthorized', { status: 401 });
  try { return Response.json(await runPriceCheck()); }
  catch (e) { await db.log('error', { where: 'price_check_http', msg: String(e.message || e) }); return new Response('error logged', { status: 500 }); }
};
