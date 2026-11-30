// Manual scout run for testing (needs the x-cron-secret header).
import { runScout } from '../../lib/scout.mjs';

export const config = { path: '/api/scout-run' };

export default async (req) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('x-cron-secret') !== secret) return new Response('unauthorized', { status: 401 });
  try { return Response.json(await runScout()); }
  catch (e) { return Response.json({ error: String(e.message || e) }, { status: 500 }); }
};
