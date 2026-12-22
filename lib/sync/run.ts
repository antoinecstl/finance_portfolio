import 'server-only';

// Synchronisation d'une connexion, côté serveur (rôle service) :
// source → mouvements → cours historiques → transactions → rapprochements
// (transferts entre comptes, soldes d'ouverture) → insertion idempotente →
// recalage sur le solde réel des portefeuilles (lib/sync/balances.ts).

import { createAdminClient } from '@/lib/supabase/server';
import { findClosestQuote, getHistoricalQuotes, searchStocks, type HistoricalQuote } from '@/lib/stock-api';
import { fxRateSymbol, normalizeToFiat } from '@/lib/fx';
import { isCashAsset, normalizeAsset } from './assets';
import { assetOfTicker, assetsOfRow, baseOfTicker, dropManuallyTracked, planBalanceAdjustments, type LedgerRow } from './balances';
import { openSecret } from './crypto-box';
import { normalizeMovements, type Holding } from './normalize';
import { matchInternalTransfers, withOpeningBalances, type StoredTransaction } from './reconcile';
import { SOURCES } from './sources';
import { SyncUserError, type ConnectionKind, type RawMovement, type SyncedTransaction } from './types';

export interface SyncOutcome {
  status: 'ok' | 'error' | 'limit_reached' | 'busy';
  inserted: number;
  /** false : la suite de l'historique arrive à la prochaine synchro. */
  complete: boolean;
  notes: string[];
  error?: string;
}

interface ConnectionRow {
  id: string;
  user_id: string;
  account_id: string;
  kind: ConnectionKind;
  identifier: string | null;
  label: string | null;
  status: string;
  cursor: Record<string, unknown> | null;
  updated_at: string;
}

const SOURCE_LABEL: Record<ConnectionKind, string> = {
  btc_address: 'Bitcoin',
  btc_xpub: 'Bitcoin',
  evm_address: 'EVM',
  sol_address: 'Solana',
  binance: 'Binance',
  coinbase: 'Coinbase',
  kraken: 'Kraken',
  bitpanda: 'Bitpanda',
};

/** Sources qui lisent le solde réel d'une adresse publique. */
const WALLET_KINDS = new Set<ConnectionKind>(['btc_address', 'btc_xpub', 'evm_address', 'sol_address']);

const TX_COLUMNS = 'id, account_id, type, date, time, created_at, amount, currency, stock_symbol, quantity, price_per_unit, target_amount, target_currency, external_id, connection_id';
const STALE_LOCK_MS = 10 * 60_000;
const INSERT_CHUNK = 800;

type StoredRow = StoredTransaction & { external_id: string | null; connection_id: string | null };

function movementAssets(movements: RawMovement[]): Map<string, string> {
  // Actif crypto → première date où il apparaît.
  const first = new Map<string, string>();
  const see = (asset: string | undefined, date: string) => {
    if (!asset) return;
    const code = normalizeAsset(asset);
    if (isCashAsset(code)) return;
    const day = date.slice(0, 10);
    if (!first.has(code) || day < first.get(code)!) first.set(code, day);
  };
  for (const m of movements) {
    see(m.asset, m.date);
    if (m.kind === 'trade') see(m.quoteAsset, m.date);
    if (m.fee) see(m.fee.asset, m.date);
  }
  return first;
}

/** Ticker coté d'une crypto : « BTC-USD », sinon celui que trouve la recherche (« UNI7083-USD »). */
async function resolveTicker(asset: string, from: string, to: string): Promise<{ ticker: string; history: HistoricalQuote[] } | null> {
  const direct = `${asset}-USD`;
  const history = await getHistoricalQuotes(direct, from, to);
  if (history.length > 0) return { ticker: direct, history };
  const results = await searchStocks(`${asset} USD`).catch(() => []);
  const match = results.find(r => new RegExp(`^${asset}\\d*-USD$`, 'i').test(r.symbol));
  if (!match) return null;
  const alt = await getHistoricalQuotes(match.symbol, from, to);
  return alt.length > 0 ? { ticker: match.symbol.toUpperCase(), history: alt } : null;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function updateConnection(id: string, patch: Record<string, unknown>) {
  const db = await createAdminClient();
  const { error } = await db.from('account_connections').update(patch).eq('id', id);
  if (error) console.error('[sync] connection update failed', id, error.message);
}

export async function syncConnection(connectionId: string, options: { deadline: number; userId?: string }): Promise<SyncOutcome> {
  const db = await createAdminClient();
  let query = db.from('account_connections').select('id, user_id, account_id, kind, identifier, label, status, cursor, updated_at').eq('id', connectionId);
  if (options.userId) query = query.eq('user_id', options.userId);
  const { data: connection } = await query.maybeSingle<ConnectionRow>();
  if (!connection) return { status: 'error', inserted: 0, complete: true, notes: [], error: 'not_found' };

  if (connection.status === 'syncing' && Date.now() - Date.parse(connection.updated_at) < STALE_LOCK_MS) {
    return { status: 'busy', inserted: 0, complete: false, notes: [] };
  }
  await updateConnection(connection.id, { status: 'syncing', last_error: null });

  try {
    const outcome = await runSync(connection, options.deadline);
    await updateConnection(connection.id, {
      status: outcome.status,
      last_synced_at: new Date().toISOString(),
      last_error: outcome.status === 'limit_reached' ? outcome.error : null,
    });
    return outcome;
  } catch (error) {
    const message = error instanceof SyncUserError ? error.message : 'La synchronisation a échoué. Réessayez plus tard.';
    if (!(error instanceof SyncUserError)) console.error('[sync] failed', connection.kind, connection.id, error);
    await updateConnection(connection.id, { status: 'error', last_error: message.slice(0, 500) });
    return { status: 'error', inserted: 0, complete: true, notes: [], error: message };
  }
}

async function runSync(connection: ConnectionRow, deadline: number): Promise<SyncOutcome> {
  const db = await createAdminClient();
  const source = SOURCES[connection.kind];

  const { data: account } = await db.from('accounts').select('id, user_id, type, currency').eq('id', connection.account_id).eq('user_id', connection.user_id).single<{ id: string; user_id: string; type: string; currency: string }>();
  if (!account) throw new SyncUserError('Compte introuvable.', 'not_found');

  let credentials: Record<string, string> | null = null;
  if (!connection.identifier) {
    const { data: secret } = await db.from('account_connection_secrets').select('ciphertext').eq('connection_id', connection.id).maybeSingle<{ ciphertext: string }>();
    if (!secret) throw new SyncUserError('Clé API absente : retirez la connexion puis ajoutez-la de nouveau.', 'unauthorized');
    credentials = openSecret(secret.ciphertext, connection.id);
  }

  const result = await source.fetchMovements({
    identifier: connection.identifier,
    credentials,
    cursor: connection.cursor ?? {},
    fetch: globalThis.fetch,
    deadline,
  });

  // Opérations de tout l'utilisateur (compte synchronisé et autres comptes, pour les transferts).
  const { data: allRows, error: txError } = await db.from('transactions').select(TX_COLUMNS).eq('user_id', connection.user_id).order('date', { ascending: true }).order('id', { ascending: true }).limit(50_000);
  if (txError) throw txError;
  const rows = (allRows ?? []) as StoredRow[];
  const existing = rows.filter(r => r.account_id === account.id);
  const others = rows.filter(r => r.account_id !== account.id && r.stock_symbol);
  const knownIds = new Set(existing.map(r => r.external_id).filter((id): id is string => !!id));
  const today = new Date().toISOString().slice(0, 10);

  // Solde réel (portefeuilles) : actif → quantité visée sur le compte.
  const { targets, own } = await balanceTargets(connection, result.balances, existing);

  // Lignes crypto déjà suivies sur le compte : même ticker, même devise.
  const holdings = new Map<string, Holding>();
  for (const r of existing) {
    if (!r.stock_symbol) continue;
    const asset = baseOfTicker(r.stock_symbol);
    if (!holdings.has(asset)) holdings.set(asset, { ticker: r.stock_symbol.toUpperCase(), currency: r.currency.toUpperCase() });
  }

  // Cours historiques (USD) des actifs vus ou à recaler, et taux de change.
  const firstSeen = movementAssets(result.movements);
  for (const asset of targets.keys()) if (!isCashAsset(asset) && !firstSeen.has(asset)) firstSeen.set(asset, today);
  const tickers = new Map<string, string>();
  const histories = new Map<string, HistoricalQuote[]>();
  for (const [asset, first] of firstSeen) {
    const known = holdings.get(asset)?.ticker;
    const from = addDays(first, -7);
    if (known && known.endsWith('-USD')) {
      const history = await getHistoricalQuotes(known, from, today);
      tickers.set(asset, known);
      if (history.length) histories.set(known, history);
      continue;
    }
    const resolved = await resolveTicker(asset, from, today);
    if (resolved) {
      tickers.set(asset, known ?? resolved.ticker);
      histories.set(resolved.ticker, resolved.history);
      if (known) histories.set(known, resolved.history);
    }
  }
  const earliest = [...firstSeen.values()].sort()[0] ?? today;
  const fx = new Map<string, HistoricalQuote[]>();
  const fxSeries = async (fiat: string) => {
    if (fx.has(fiat)) return fx.get(fiat)!;
    const symbol = fxRateSymbol(fiat);
    const series = symbol ? await getHistoricalQuotes(symbol, addDays(earliest, -7), today) : [];
    fx.set(fiat, series);
    return series;
  };
  const fiats = new Set<string>([normalizeToFiat(account.currency), 'USD', ...existing.filter(r => r.stock_symbol).map(r => normalizeToFiat(r.currency))]);
  for (const fiat of fiats) if (fiat !== 'EUR') await fxSeries(fiat);

  /** Cours d'un ticker (série en USD) dans une devise : USD → EUR par EURUSD, puis EUR → devise. */
  const priceOfTicker = (ticker: string, date: string, currency: string): number | null => {
    const series = histories.get(ticker.toUpperCase());
    const quote = series ? findClosestQuote(series, date) : null;
    if (!quote || !(quote.close > 0)) return null;
    // Cours trop éloigné de la date (actif coté depuis peu) : pas de valeur inventée.
    if (Math.abs(Date.parse(quote.date) - Date.parse(date)) > 10 * 86_400_000) return null;
    const usd = quote.close;
    const fiat = normalizeToFiat(currency);
    if (fiat === 'USD') return usd;
    const eurUsd = fx.get('USD') ? findClosestQuote(fx.get('USD')!, date)?.close : null;
    if (!eurUsd) return null;
    const eur = usd / eurUsd;
    if (fiat === 'EUR') return eur;
    const eurX = fx.get(fiat) ? findClosestQuote(fx.get(fiat)!, date)?.close : null;
    return eurX ? eur * eurX : null;
  };
  const priceAt = (asset: string, date: string, currency: string) => {
    const ticker = tickers.get(normalizeAsset(asset));
    return ticker ? priceOfTicker(ticker, date, currency) : null;
  };

  const label = connection.label || SOURCE_LABEL[connection.kind];
  const source_prefix = `${connection.kind}:${connection.identifier ?? connection.id}`.slice(0, 120);
  const normalized = normalizeMovements(result.movements, {
    source: source_prefix,
    label,
    accountCurrency: normalizeToFiat(account.currency) === 'EUR' ? 'EUR' : account.currency.toUpperCase(),
    holdings,
    tickerFor: asset => tickers.get(asset) ?? `${asset}-USD`,
    priceAt,
  });

  // Déjà en base : ignoré avant les rapprochements (sinon compté deux fois).
  let incoming = normalized.transactions.filter(t => !knownIds.has(t.external_id));

  // Actifs déjà saisis à la main : pas de réimport de leur historique (doublons),
  // leur quantité est recalée sur le solde réel.
  const manualRows = existing.filter(r => !r.connection_id && !r.external_id);
  const manual = dropManuallyTracked(incoming, manualRows, new Set(targets.keys()));
  incoming = manual.kept;

  // Transferts entre comptes de l'utilisateur.
  const match = matchInternalTransfers(incoming, account.id, existing, rows.filter(r => r.account_id !== account.id));
  incoming = incoming.map((t, i) => (match.incomingPrices.has(i) ? { ...t, price_per_unit: match.incomingPrices.get(i)! } : t));
  for (const [id, price] of match.storedPrices) {
    const row = others.find(r => r.id === id);
    if (!row?.external_id) continue; // jamais une opération saisie à la main
    await db.from('transactions').update({ price_per_unit: price }).eq('id', id).eq('user_id', connection.user_id);
  }

  // Soldes d'ouverture si la source ne remonte pas au début.
  const { transactions, openings } = withOpeningBalances(existing, incoming, {
    source: source_prefix,
    label,
    priceAt: (ticker, date, currency) => priceOfTicker(ticker, date, currency),
  });

  let inserted = 0;
  for (let i = 0; i < transactions.length; i += INSERT_CHUNK) {
    const chunk = transactions.slice(i, i + INSERT_CHUNK);
    const { data, error } = await db.rpc('sync_insert_transactions', {
      p_user_id: connection.user_id,
      p_account_id: account.id,
      p_connection_id: connection.id,
      p_transactions: chunk satisfies SyncedTransaction[],
    });
    if (error) {
      if (/FREE_TIER_LIMIT/.test(error.message)) {
        return { status: 'limit_reached', inserted, complete: false, notes: result.notes, error: 'Limite de transactions de l\'offre Free atteinte : passez Pro pour synchroniser tout l\'historique.' };
      }
      if (/INVALID_ACCOUNT_SEQUENCE/.test(error.message)) {
        console.error('[sync] sequence rejected', connection.id, error.message);
        throw new SyncUserError('Les opérations récupérées ne s\'enchaînent pas avec celles déjà saisies sur ce compte (solde négatif). Synchronisez plutôt sur un compte dédié.', 'sequence');
      }
      throw error;
    }
    inserted += Number((data as { inserted?: number } | null)?.inserted ?? 0);
  }

  // Recalage sur le solde réel : une ligne d'ajustement par actif et par mois.
  const adjusted = await applyBalanceAdjustments({
    connection,
    accountId: account.id,
    targets,
    rows: [...existing, ...transactions],
    lineFor: asset => {
      const known = holdings.get(asset);
      if (known) return known;
      const synced = transactions.find(t => t.stock_symbol && assetOfTicker(t.stock_symbol) === asset);
      if (synced?.stock_symbol) return { ticker: synced.stock_symbol.toUpperCase(), currency: synced.currency.toUpperCase() };
      const ticker = tickers.get(asset);
      return ticker ? { ticker, currency: normalizeToFiat(account.currency) === 'EUR' ? 'EUR' : account.currency.toUpperCase() } : null;
    },
    // Une ligne secondaire (BTC-USD à côté de BTC-EUR) prend le cours de son actif.
    priceOf: (ticker, currency) => priceOfTicker(ticker, today, currency) ?? priceAt(assetOfTicker(ticker), today, currency),
    today,
    label,
    prefix: source_prefix,
  });
  inserted += adjusted.inserted;

  await updateConnection(connection.id, {
    cursor: own
      ? { ...result.cursor, balances: Object.fromEntries(own), balanceAssets: [...own].filter(([, q]) => q > 0).map(([a]) => a) }
      : result.cursor,
  });

  const notes = [...result.notes, ...adjusted.notes];
  if (manual.skippedAssets.length > 0) notes.push(`Déjà saisi${manual.skippedAssets.length > 1 ? 's' : ''} à la main sur ce compte : ${manual.skippedAssets.join(', ')}. Votre historique est conservé, la quantité suit le solde réel.`);
  if (normalized.unpriced.length > 0) notes.push(`Sans cours, non importé${normalized.unpriced.length > 1 ? 's' : ''} : ${normalized.unpriced.slice(0, 8).join(', ')}${normalized.unpriced.length > 8 ? '…' : ''}.`);
  if (openings.length > 0) notes.push('Historique incomplet côté source : un solde d\'ouverture a été ajouté au début.');
  if (match.incomingPrices.size + match.storedPrices.size > 0) notes.push('Transferts entre vos comptes reconnus : le prix de revient d\'origine est conservé.');
  return { status: 'ok', inserted, complete: result.complete, notes };
}


// ── Solde réel des portefeuilles ────────────────────────────────────────────

/**
 * Quantité visée par actif : solde lu par cette connexion, plus celui des
 * autres adresses du même compte qui portent l'actif. Un actif aussi alimenté
 * par une plateforme (sans solde fiable ici) n'est pas recalé.
 */
async function balanceTargets(
  connection: ConnectionRow,
  balances: Record<string, number> | undefined,
  existing: StoredRow[],
): Promise<{ targets: Map<string, number>; own: Map<string, number> | null }> {
  const targets = new Map<string, number>();
  if (!balances || !WALLET_KINDS.has(connection.kind)) return { targets, own: null };

  const own = new Map<string, number>();
  for (const [raw, quantity] of Object.entries(balances)) {
    if (!Number.isFinite(quantity) || quantity < 0) continue;
    const asset = normalizeAsset(raw);
    own.set(asset, (own.get(asset) ?? 0) + quantity);
  }
  // Un actif lu la dernière fois mais absent aujourd'hui (compte de jeton fermé) : solde nul.
  const previous = (connection.cursor?.balanceAssets as string[] | undefined) ?? [];
  for (const asset of previous) if (!own.has(asset)) own.set(asset, 0);

  const db = await createAdminClient();
  const { data } = await db.from('account_connections').select('id, kind, cursor').eq('account_id', connection.account_id).eq('user_id', connection.user_id);
  const siblings = ((data ?? []) as Array<{ id: string; kind: ConnectionKind; cursor: Record<string, unknown> | null }>).filter(c => c.id !== connection.id);

  // Actifs qu'une autre source alimente sans solde connu : pas de recalage.
  const blocked = new Set<string>();
  for (const sibling of siblings) {
    const known = WALLET_KINDS.has(sibling.kind) && sibling.cursor?.balances && typeof sibling.cursor.balances === 'object';
    if (known) continue;
    for (const r of existing) if (r.connection_id === sibling.id) for (const a of assetsOfRow(r)) blocked.add(a);
  }

  for (const [asset, quantity] of own) {
    if (blocked.has(asset)) continue;
    let total = quantity;
    for (const sibling of siblings) {
      const other = (sibling.cursor?.balances as Record<string, number> | undefined)?.[asset];
      if (WALLET_KINDS.has(sibling.kind) && Number.isFinite(other)) total += Number(other);
    }
    targets.set(asset, total);
  }
  return { targets, own };
}

async function applyBalanceAdjustments(input: {
  connection: ConnectionRow;
  accountId: string;
  targets: Map<string, number>;
  rows: LedgerRow[];
  lineFor: (asset: string) => { ticker: string; currency: string } | null;
  priceOf: (ticker: string, currency: string) => number | null;
  today: string;
  label: string;
  prefix: string;
}): Promise<{ inserted: number; notes: string[] }> {
  if (input.targets.size === 0) return { inserted: 0, notes: [] };
  const db = await createAdminClient();
  const month = input.today.slice(0, 7);
  const { actions, unpriced } = planBalanceAdjustments({
    rows: input.rows,
    targets: input.targets,
    lineFor: input.lineFor,
    priceOf: input.priceOf,
    adjustmentId: asset => `${input.prefix}:balance:${asset}:${month}`.slice(0, 200),
    date: input.today,
    // Fin de journée : après toutes les opérations du jour, saisies ou synchronisées.
    time: '23:59:59',
    label: input.label,
  });

  const notes: string[] = [];
  const done: string[] = [];
  let inserted = 0;
  const inserts = actions.filter(a => a.kind === 'insert');
  if (inserts.length > 0) {
    const { data, error } = await db.rpc('sync_insert_transactions', {
      p_user_id: input.connection.user_id,
      p_account_id: input.accountId,
      p_connection_id: input.connection.id,
      p_transactions: inserts.map(a => a.row),
    });
    if (error) {
      console.warn('[sync] balance adjustment insert failed', input.connection.id, error.message);
      notes.push(/FREE_TIER_LIMIT/.test(error.message)
        ? 'Limite de transactions de l\'offre Free atteinte : quantités non recalées sur le solde réel.'
        : 'Recalage sur le solde réel reporté à la prochaine synchronisation.');
    } else {
      inserted += Number((data as { inserted?: number } | null)?.inserted ?? 0);
      done.push(...inserts.map(a => a.asset));
    }
  }
  for (const action of actions) {
    if (action.kind === 'insert') continue;
    const { error } = action.kind === 'update'
      ? await db.from('transactions')
        .update({ type: action.row.type, amount: action.row.amount, currency: action.row.currency, quantity: action.row.quantity, price_per_unit: action.row.price_per_unit, description: action.row.description })
        .eq('id', action.id).eq('user_id', input.connection.user_id).eq('connection_id', input.connection.id)
      : await db.from('transactions').delete().eq('id', action.id).eq('user_id', input.connection.user_id).eq('connection_id', input.connection.id);
    if (error) {
      console.warn('[sync] balance adjustment change failed', input.connection.id, error.message);
      notes.push('Recalage sur le solde réel reporté à la prochaine synchronisation.');
    } else if (action.kind === 'update') {
      done.push(action.asset);
    }
  }

  if (done.length > 0) notes.push(`Quantités recalées sur le solde réel : ${[...new Set(done)].sort().join(', ')}.`);
  if (unpriced.length > 0) notes.push(`Sans cours, non recalé${unpriced.length > 1 ? 's' : ''} : ${unpriced.slice(0, 8).join(', ')}.`);
  return { inserted, notes: [...new Set(notes)] };
}
