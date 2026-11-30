# Signal Force engine (phase 1: record only)

Records buys by tracked smart-money wallets on Solana, runs the Auditor safety
checks on each token, and tracks what the price did at +5m, +15m, +1h and +4h.
It never places trades and holds no wallet keys.

## Pieces
- `netlify/functions/helius-webhook.mjs` receives Helius webhooks at `/api/helius`
- `lib/auditor.mjs` checks A1 liquidity, A2 pool age, A3 top-10 holders, A5 mint/freeze authority
- `lib/pricecheck.mjs` + scheduled function fill in outcomes every 5 minutes
- `netlify/functions/dashboard-data.mjs` serves `/api/dashboard`; `public/index.html` is the dashboard
- `supabase/schema.sql` creates the tables (already run on the signal-force-engine project)

## Environment variables (Netlify)
SUPABASE_URL, SUPABASE_SERVICE_KEY, HELIUS_API_KEY, HELIUS_WEBHOOK_SECRET, CRON_SECRET

## Deploy
From this folder: `npx netlify-cli deploy --prod --site 1b2d58f2-be2d-4a16-b99d-0724ea684fec`
Tests: `npm install && npm test`
