// Every minute: re-price open PAPER positions and apply exits (stop, take-profits, trailing, time stops).
import { managePositions } from '../../lib/paper.mjs';
import { db } from '../../lib/db.mjs';

export const config = { schedule: '* * * * *' };

export default async () => {
  try { await managePositions(); }
  catch (e) { await db.log('error', { where: 'paper-manage', msg: String(e.message || e) }); }
};
