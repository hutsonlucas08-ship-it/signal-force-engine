// Manual triggers for testing (need the x-cron-secret header): ?job=leaders | manage
import { syncLeaders } from '../../lib/leaders.mjs';
import { managePositions } from '../../lib/paper.mjs';

export const config = { path: '/api/paper-run' };

export default async (req) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('x-cron-secret') !== secret) return new Response('unauthorized', { status: 401 });
  const job = new URL(req.url).searchParams.get('job');
  try {
    if (job === 'leaders') return Response.json(await syncLeaders());
    if (job === 'manage') return Response.json(await managePositions());
    return Response.json({ error: 'job must be leaders or manage' }, { status: 400 });
  } catch (e) { return Response.json({ error: String(e.message || e) }, { status: 500 }); }
};
