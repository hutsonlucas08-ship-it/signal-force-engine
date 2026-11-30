// Auditor: plain yes/no token safety checks. A failed check always wins.
// Thresholds live here, in one place. Change one at a time and note the date.
export const AUDITOR_CONFIG = {
  version: '2026-11-30',
  A1_min_liquidity_usd: 20000,  // pool liquidity below this -> KILL
  A2_max_age_hours: 6,          // pool older than this -> KILL
  A3_max_top10_pct: 35,         // top 10 wallets (excluding pools/programs) above this % -> KILL
  // A4 (dev wallet share) is not implemented yet: needs reliable creator detection.
  // A5: mint or freeze authority still active -> KILL
  // A6 (dev sends tokens to an exchange while holding) belongs to the trading phase.
};

import { tokenFacts } from './market.mjs';

export async function audit(mint, pair, now = Date.now()) {
  const c = AUDITOR_CONFIG;
  const checks = { config_version: c.version };
  const kills = [];

  // A1 liquidity
  const liq = pair?.liquidity?.usd ?? null;
  checks.A1 = { liquidity_usd: liq };
  if (liq === null) kills.push('A1 no pool data');
  else if (liq < c.A1_min_liquidity_usd) kills.push(`A1 liquidity $${Math.round(liq).toLocaleString('en-US')}`);

  // A2 age
  const created = pair?.pairCreatedAt ?? null; // DexScreener gives milliseconds
  const ageH = created ? (now - created) / 3.6e6 : null;
  checks.A2 = { age_hours: ageH === null ? null : Number(ageH.toFixed(2)) };
  if (ageH === null) kills.push('A2 age unknown');
  else if (ageH > c.A2_max_age_hours) kills.push(`A2 age ${ageH.toFixed(1)}h`);

  // A3 + A5 need on-chain data
  try {
    const f = await tokenFacts(mint);
    checks.A3 = { top10_pct: f.top10Pct === null ? null : Number(f.top10Pct.toFixed(1)), excluded_program_accounts: f.excludedProgramOwned };
    if (f.top10Pct === null) kills.push('A3 holders unknown');
    else if (f.top10Pct > c.A3_max_top10_pct) kills.push(`A3 top 10 hold ${f.top10Pct.toFixed(0)}%`);

    checks.A5 = { mint_authority: f.mintAuthority, freeze_authority: f.freezeAuthority };
    if (f.mintAuthority) kills.push('A5 mint authority active');
    if (f.freezeAuthority) kills.push('A5 freeze authority active');
  } catch (e) {
    checks.onchain_error = String(e.message || e);
    kills.push('A3/A5 on-chain check failed');
  }

  checks.A4 = { status: 'not implemented' };
  return { verdict: kills.length ? 'KILL' : 'PASS', kill_reasons: kills, checks };
}
