# CLAUDE.md

Project guide for Claude Code when working in this repository.

## Project

Fi-Hub is a French personal finance and portfolio tracking SaaS.

- Production domain: `https://fi-hub.subleet.com`
- Sitemap: `https://fi-hub.subleet.com/sitemap.xml`
- Stack: Next.js 16 App Router, React 19, TypeScript, Tailwind CSS v4, Supabase, Paddle, Vercel Analytics, Vercel Speed Insights, Vitest, ESLint.

## Repository Map

- `app/`: Next.js App Router routes, route groups, API routes, metadata, sitemap, robots.
- `app/(marketing)`: public landing page, legal pages, SEO JSON-LD.
- `app/(auth)`: login, signup, password reset.
- `app/(app)`: authenticated product pages, including settings and billing.
- `components/`: shared UI and marketing components.
- `lib/`: business logic, plan definitions, Supabase clients, Paddle helpers, portfolio calculations, import/export, email.
- `supabase/functions/new-signup-notification`: Supabase Edge Function for signup notifications through Slack/Discord webhooks.
- `marketing/`: launch and marketing notes.

## Common Commands

- `npm run dev`: start the local Next.js dev server.
- `npx tsc --noEmit`: type-check.
- `npm run lint`: run ESLint.
- `npm run build`: production build.
- `npm test`: run Vitest tests.

On Windows, local builds may need:

```powershell
$env:NEXT_TURBOPACK_EXPERIMENTAL_USE_SYSTEM_TLS_CERTS='1'; npm run build
```

If `npm install` hits optional peer dependency conflicts, use `--legacy-peer-deps`. This was needed when adding the Vercel Analytics packages because npm tried to resolve optional Svelte/Vite peers that are not used by this Next.js app.

Before pushing a `package-lock.json` change, check it the way CI does: `rm -rf node_modules && npm ci` under Node 22 (CI runs Node 22; CI and the Vercel install are strict, so a lockfile written with `--legacy-peer-deps` can pass locally and fail there). Vitest is on 4.x; moving to 5.x also needs `@types/node` 22+. If npm 10 crashes with `Cannot read properties of null (reading 'edgesOut')`, generate the lockfile with `npx npm@11 install`, then verify with `npm ci`.

## Known Local Warnings

- `npm run lint` reports warnings only: `react-hooks/set-state-in-effect` (downgraded to warn after the Next 16.4 upgrade, existing data-loading hooks to migrate) and an unused helper in `lib/portfolio-calculator.ts`.
- Local `npm run build` may log `UNABLE_TO_VERIFY_LEAF_SIGNATURE` while fetching static marketing chart data. The build can still pass.

## Environment

Never commit secrets. Important environment variables include:

- `NEXT_PUBLIC_APP_URL`: should be `https://fi-hub.subleet.com` in production.
- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `NEXT_PUBLIC_PADDLE_ENV`: `sandbox` or `production`.
- `NEXT_PUBLIC_PADDLE_CLIENT_TOKEN`
- `NEXT_PUBLIC_PADDLE_PRO_PRICE_ID`
- `NEXT_PUBLIC_PADDLE_PRO_YEARLY_PRICE_ID`
- `PADDLE_API_KEY`
- `PADDLE_WEBHOOK_SECRET`
- `PADDLE_PRO_PRICE_ID`
- `PADDLE_PRO_YEARLY_PRICE_ID`
- `RESEND_API_KEY` / `RESEND_FROM` for transactional email.
- `FREE_IMPORT_DAILY_BUDGET`: optional, shared daily cap on Free statement analyses (default 200).
- `CRON_SECRET`: required for the monthly digest cron (`vercel.json`); Vercel sends it as a bearer token. Without it the cron route answers 503.
- `DIGEST_SECRET`: optional, signs the digest unsubscribe links (falls back to `CRON_SECRET`, then the service role key).
- `SEC_USER_AGENT`: app name + contact email sent to SEC EDGAR (market explorer, US company accounts).
- `CONNECTIONS_ENCRYPTION_KEY`: 32 bytes (base64 or hex) encrypting exchange API keys of crypto sync connections. Without it, exchanges cannot be connected (addresses still work). Never rotate without re-encrypting `account_connection_secrets`.
- `ETHERSCAN_API_KEY`: Etherscan API v2 key (EVM address sync). `HELIUS_API_KEY`: Helius key (Solana address sync).
- Supabase Edge Function signup notifications use function secrets such as `SIGNUP_SLACK_WEBHOOK_URL`, `SIGNUP_DISCORD_WEBHOOK_URL`, `APP_URL`, or `NEXT_PUBLIC_APP_URL`.

## App Layout

- `AuthProvider` (`lib/auth.tsx`, browser Supabase client) is mounted in the `(auth)` and `(app)` layouts only, never in the root layout: public pages must not load the Supabase client.
- Session refresh and route protection run in `proxy.ts` (Next 16 name for the former `middleware.ts`), logic in `lib/supabase/middleware.ts`.
- Authenticated pages render inside `components/app-shell/AppShell.tsx`, mounted in `app/(app)/layout.tsx`. Same information architecture on every screen: Accueil · Portefeuille (Positions, Comptes) · Activité (Transactions, Dividendes) · Marchés, then tools and account (`DASHBOARD_GROUPS` in `components/app-shell/navigation.ts`).
  - From `xl` (1280px): fixed sidebar.
  - Below: bottom tab bar (`nav[data-bottom-nav]`, safe-area aware), slim top bar (logo + Pro) with a segmented control for the current group's sub-pages, and a « Plus » sheet (import, settings pages, admin, sign-out). Content reserves the bar height; fixed bottom UI uses `var(--app-bottom-nav)` (see Toast).
- Dashboard sections are client-side tabs synced with `?tab=` (`components/app-shell/navigation.ts`); use `navigateToDashboardTab` / `dashboardTabHref` rather than duplicating tab lists.
- New users go through the onboarding tunnel (`components/Onboarding.tsx`, logic in `lib/onboarding.ts`) until `profiles.onboarded_at` is set: profile, first account, first transaction (a purchase is saved with the deposit that funded it), then the optional import (offered once on Free). `app/(app)/layout.tsx` resumes at the right step from existing accounts and transactions; `/api/account/onboard` takes `step: 'profile' | 'complete'`.
- Securities are shown by name, code second (« L'Oréal », OR.PA): helpers in `lib/instrument-names.ts` (prettify upper-case provider names, short chart labels) and the browser name registry `lib/instrument-names-client.ts` (`useInstrumentNames`, fed by quotes and searches). Never display a bare ticker when a name is known.
- Price history and FX requests go through `lib/shared-fetch.ts` (one request per URL, the « Rafraîchir » button calls `refreshSharedData`) and `lib/fx-client.ts` (last known rate as fallback, `FxNotice` banner when a rate is stale or missing). Charts take `error`/`onRetry` and show `ChartUnavailable` on a failed load: never the « add transactions » empty state.
- Amount inputs are text fields with `inputMode="decimal"` parsed by `lib/decimal.ts` (comma or dot).
- Quick portfolio entry (`components/QuickPortfolioForm.tsx`, `lib/quick-portfolio.ts`, `POST /api/positions/quick`): one row per security already held (quantity, cost price) plus cash; saved atomically as one opening deposit per currency and one buy per security through `insert_transactions_batch`. Offered in onboarding (import first, then quick entry, then single operation) and from the Positions tab. Cost price and unrealised gains are exact; past performance needs the real history.
- PEA tracker (`lib/pea.ts`, `components/PeaStatusCard.tsx`): deposits vs the 150 000 € cap and the 5-year date, from the declared `accounts.opened_on` (never from `created_at`, which is when the account was added to Fi-Hub).
- Year-to-date stats (`lib/account-stats.ts`): when an account is empty on 31/12 the Modified Dietz window starts at its first operation of the year, not on 1 January.
- Wrap page content in `PageContainer` (shared max width and gutters, so edges align across pages) and start pages with `PageHeader` (`components/app-shell/PageLayout.tsx`). Do not add per-page back links or full-screen backgrounds.

## Market Explorer

- Pages `app/(app)/marches` (home: search, holdings, indices) and `app/(app)/marches/[symbol]` (symbol page). Specs: `docs/specs/explorateur-marches.md` (v1) and `docs/specs/explorateur-marches-v2.md` (adaptive page, sources, resilience); competitor notes in `docs/analyses/baggr.md`.
- The symbol page adapts to the asset class (`lib/market/asset-class.ts`): tabs in `?vue=` — equity: Aperçu, Performance, Finances, Valorisation, Profil; ETF: + Composition; crypto: + Marché; index/other: Aperçu, Performance. A tab loads its data only when opened; modules hide when their data is missing (never an empty section).
- Routes `app/api/market/{chart,overview,performance,fundamentals,valuation,details,news,similar}` (session + 60 req/min via `lib/market/route-guard.ts`). Server composition lives in `lib/market/services/*` (`server-only`); pure, tested logic in `lib/market/*` (performance, history, valuation, details, sec parsing); UI in `components/market`.
- Sources: `lib/stock-api.ts` (chart, timeseries, `getQuoteSummary` / `getQuoteSummaryRaw` with a cookie/crumb session, search, news) and SEC EDGAR `companyfacts` for US companies (`lib/market/sources/sec.ts`, US GAAP 10-K facts, merged with the provider in `lib/market/history.ts`, official values win). SEC needs `SEC_USER_AGENT` (app name + contact email). Never name the market data provider in the UI.
- Resilience: `lib/market/sources/resilient-fetch.ts` (timeout, one retry, per-source circuit breaker) and `lib/market/sources/cache.ts` (instance memory + `market_data_cache` table, service role only, migration `20261014_market_data_cache.sql`; serves the last good copy marked `stale` when a source fails; works memory-only without the table). Cache compact computed results, never raw provider payloads.
- Favorites: star on the symbol page, « Favoris » block on the markets home; table `watchlist_items` (RLS, 100 per user, migration `20261113_watchlist_items.sql`), route `app/api/market/watchlist`, client store `components/market/useWatchlist.ts`.
- Finances tab starts with quarterly results (`lib/market/earnings.ts`: EPS vs consensus, revenue and net income per quarter, analyst estimates, next earnings date). Similar securities at the bottom of every symbol page (`lib/market/similar.ts`: same industry by market cap, then « souvent consultés »), loaded when scrolled near.
- Charts follow one y-scale per chart (no dual axis); multi-series colors use the validated `--series-1..4` tokens in fixed order.

## Crypto Sync

- Spec: `docs/specs/synchro-crypto.md`. A CRYPTO account gets connections (`account_connections`, migration `20261207_b_account_connections.sql`): Bitcoin address or xpub/ypub/zpub (all addresses of a Ledger account, derived locally), EVM address (Ethereum, Arbitrum, Base, Optimism, Polygon, BNB Chain), Solana address, or a read-only exchange key (Binance, Coinbase CDP, Kraken, Bitpanda), encrypted in `account_connection_secrets` (service role only, `lib/sync/crypto-box.ts`).
- Engine `lib/sync`: sources (`sources/*`, network only) return `RawMovement`s; `swaps.ts` groups legs into trades; `normalize.ts` turns them into transactions (fiat and stablecoins are cash, cryptos are positions, receptions/sends are `TRANSFER_IN`/`TRANSFER_OUT` at the day price, unknown tokens skipped); `reconcile.ts` matches transfers between the user's accounts (cost price carried over) and adds opening balances when the source history is incomplete; `run.ts` orchestrates and inserts through `sync_insert_transactions` (idempotent on `external_id`, Free limit, account validated once per batch).
- Routes `app/api/connections` (list, add + first sync), `[id]` (DELETE, `?purge=1` also removes its operations via `sync_delete_connection`), `[id]/sync`; daily cron `/api/cron/sync-connections` (`CRON_SECRET`). Sync routes run in `fra1` through `functions.regions` in `vercel.json` (Binance blocks US servers; `preferredRegion` is deprecated in Next 16). Free: one connection (`maxConnections`).
- Token allowlists (EVM contracts, Solana mints) are closed on purpose: scam tokens sent to addresses must never show up.
- Real balances (`lib/sync/balances.ts`): wallet sources (Bitcoin via mempool.space with blockstream.info failover, EVM native balance + `balanceOf` of followed tokens through Etherscan, Solana RPC on Helius) return `SourceResult.balances`. After the history, one adjustment line per asset and per month (`external_id` `<prefix>:balance:<ASSET>:<YYYY-MM>`, transfer or deposit/withdrawal at the day price, 23:59:59) is inserted or updated so the account quantity equals the real balance (summed over the account's wallet connections; assets also fed by an exchange connection are not recalibrated). The comparison is per underlying asset (`assetOfTicker`), never per ticker: BTC-EUR and BTC-USD lines add up and keep their own cost price; a decrease is spread over the lines (extra ids suffixed `:<TICKER>:<CURRENCY>`), none below zero. Assets already entered by hand on the account are not re-imported from history (no duplicates, manual cost price kept); the real balance recalibrates them.
- Liquid staking tokens (stETH, wstETH, cbETH, mSOL, JitoSOL) are distinct assets with their own price, never merged into ETH or SOL; only 1:1 wrappers (WETH, WBTC, cbBTC, wSOL, WBNB) are.

## Billing and Paddle

- Billing UI lives in `app/(app)/settings/billing`.
- Free import cost caps in `app/api/import/parse`: 10 analyses per day and 25 distinct documents per Free account before a batch is validated, plus a shared daily budget for all Free accounts (`FREE_IMPORT_DAILY_BUDGET`, default 200).
- Shared visible plan names, prices, labels, limits, and savings helpers live in `lib/plans.ts`.
- Current Pro messaging:
  - Monthly: `Premier mois gratuit`.
  - Yearly: `-17%` and `2 mois offerts`.
- Free includes one offered statement import (one validated batch, up to 5 documents, still capped by `maxTransactions`): `includedImports` / `importAccess` in `lib/plans.ts`, `getImportAccess` in `lib/subscription.ts`, enforced in `app/api/import/{parse,commit}` (Free parses also capped per day with `sharedRateLimit`) and in Postgres (migration `20261016_free_first_import.sql`). Unlimited import stays Pro.
- Paddle price IDs come from env vars, not from `lib/plans.ts`.
- Paddle webhook route: `app/api/webhooks/paddle/route.ts`.
- Paddle server helper: `lib/paddle.ts`.
- Paddle.js must be allowed by CSP in `next.config.ts`: `https://cdn.paddle.com`.

## Supabase

- Browser/server/admin Supabase clients live in `lib/supabase`.
- Do not store app secrets through Postgres `ALTER DATABASE SET app.settings.*` on Supabase hosted projects.
- Use Supabase Edge Function secrets for function configuration.
- The signup notification system is implemented as a Supabase Edge Function under `supabase/functions/new-signup-notification`.
- Prefer selecting the Edge Function directly in the Supabase Dashboard Auth Hook UI when available.

## Public API and AI Plugins

- Pro-only (`api_access` feature in `lib/plans.ts`, enforced in Postgres through `public.user_has_pro_access`). Read-only access for AI assistants and scripts.
- Two ways to authenticate, both sending `Authorization: Bearer fih_...`:
  - Personal tokens created/revoked in `app/(app)/settings/api` (routes `app/api/api-tokens`).
  - OAuth 2.1 (PKCE S256, dynamic client registration) for Claude/ChatGPT connectors: metadata in `app/.well-known/*`, consent screen `app/oauth/authorize`, endpoints `app/api/oauth/{register,token,revoke,authorize}`. Access tokens last 1 h, refresh tokens 60 days with rotation. OAuth grants are `api_tokens` rows with `kind = 'oauth'`.
- Only SHA-256 hashes of tokens, codes and secrets are stored (migrations `20260930_api_tokens.sql`, `20261001_public_api_hardening.sql`).
- REST: `app/api/v1/*` (`me`, `portfolio`, `accounts`, `positions`, `transactions`), OpenAPI 3.1 spec at `/api/v1/openapi.json` for ChatGPT GPT Actions. MCP: stateless Streamable HTTP JSON-RPC server at `/api/mcp`.
- Data isolation lives in Postgres: the app passes the bearer token to `security definer` functions (`api_authenticate`, `api_accounts`, `api_transactions`, `api_profile`) that resolve the owner themselves. They are executable by `service_role` only. Never read user data for the public API with a `user_id` coming from application code.
- Rate limits are shared across instances in Postgres (`api_rate_limits` + `api_rate_limit_hit`): 60 req/min per token, plus per-IP limits on OAuth registration and token endpoints.
- Logic lives in `lib/public-api`.

## Security

- Last audits: `docs/audit-2026-11.md` (full audit: security, database, performance, product, compliance) and `docs/securite/audit-2026-10.md` (security).
- Postgres grants `EXECUTE` to everyone by default: a new function in `public` must `revoke execute ... from public, anon` (trigger functions: also from `authenticated`). See `20261113_y_harden_function_privileges.sql`.
- New RLS policies use `(select auth.uid())`, evaluated once per query. Exception: `import_jobs`, whose insert policy reads the table itself; wrapping its policies fails with « infinite recursion detected in policy ».
- Anything that costs money per call (OCR, LLM) must use `sharedRateLimit` (`lib/shared-rate-limit.ts`, Postgres counter); `lib/rate-limit.ts` is per-instance memory only. Give each route its own bucket prefix.
- Never trust `custom_data.user_id` from Paddle alone: it is set by the browser at checkout. Bind subscription changes to `paddle_subscription_id` / customer.
- New `SECURITY DEFINER` functions that take a user id must `revoke execute ... from public, anon, authenticated`.
- Return generic error messages to the browser; keep provider details in server logs.

## SEO and Analytics

- Google Search site name is intended to be `fi-hub.subleet.com`.
- Keep `WebSite` JSON-LD on the marketing homepage aligned with `openGraph.siteName`.
- Vercel Analytics and Speed Insights are mounted globally in `app/layout.tsx`. Funnel events (`track` from `@vercel/analytics`): `signup_completed`, `onboarding_completed`, `upgrade_clicked`, `checkout_completed`.
- Auth errors shown to users go through `authErrorMessage` (`lib/auth-errors.ts`), never the provider's raw English message.
- Monthly digest email: `lib/digest.ts` (period, figures, HTML; pure and tested), `lib/monthly-digest.ts` (server run), cron `GET /api/cron/monthly-digest` scheduled daily in `vercel.json` (sends once per user and month through `profiles.monthly_digest_sent_for`, only during the first 7 days of the month; `?dry=1` computes without sending at any time, `&html=1` returns a preview), unsubscribe `GET/POST /api/digest/unsubscribe` with a signed link, toggle in Settings → Profil (`profiles.monthly_digest`). Never send when a held security has no quote for the period.
- Vercel dev analytics scripts are allowed in CSP through `https://va.vercel-scripts.com`.
- `app/sitemap.ts` and `app/robots.ts` use `NEXT_PUBLIC_APP_URL`.

## Development Guidelines

- Preserve existing App Router server/client boundaries.
- Prefer shared constants and helpers already in `lib/` over duplicating business rules in UI components.
- Keep pricing and plan copy centralized in `lib/plans.ts` where possible.
- Do not revert unrelated uncommitted changes.
- For code changes, run at least `npx tsc --noEmit`; add lint/build/tests depending on the risk and touched files.
- Keep changes focused. Avoid unrelated refactors when fixing production issues.
- `exceljs` is in `serverExternalPackages` (`next.config.ts`) and `unzipper` is overridden to a patched 0.12.x in `package.json`: 0.12 has an optional AWS SDK `require` the bundler cannot resolve. Excel import reads with `xlsx.load` (JSZip).
