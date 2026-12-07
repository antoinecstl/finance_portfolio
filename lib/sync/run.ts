import 'server-only';

// Synchronisation d'une connexion, côté serveur (rôle service) :
// source → mouvements → cours historiques → transactions → rapprochements
// (transferts entre comptes, soldes d'ouverture) → insertion idempotente.

import { createAdminClient } from '@/lib/supabase/server';
import { findClosestQuote, getHistoricalQuotes, searchStocks, type HistoricalQuote } from '@/lib/stock-api';
import { fxRateSymbol, normalizeToFiat } from '@/lib/fx';
import { isCashAsset, normalizeAsset } from './assets';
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

const TX_COLUMNS = 'id, account_id, type, date, time, created_at, amount, currency, stock_symbol, quantity, price_per_unit, target_amount, target_currency, external_id, connection_id';
const STALE_LOCK_MS = 10 * 60_000;
const INSERT_CHUNK = 800;

type StoredRow = StoredTransaction & { external_id: string | null; connection_id: string | null };

function baseOfTicker(ticker: string): string {
  return ticker.toUpperCase().replace(/-(USD|USDT|EUR|GBP|BTC|ETH)$/, '');
}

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
  const { data: allRows, error: txError } = await db.from('transactions').select(TX_COLUMNS).eq('user_id', connection.user_id).order('date', { ascending: true }).limit(50_000);
  if (txError) throw txError;
  const rows = (allRows ?? []) as StoredRow[];
  const existing = rows.filter(r => r.account_id === account.id);
  const others = rows.filter(r => r.account_id !== account.id && r.stock_symbol);
  const knownIds = new Set(existing.map(r => r.external_id).filter((id): id is string => !!id));

  // Lignes crypto déjà suivies sur le compte : même ticker, même devise.
  const holdings = new Map<string, Holding>();
  for (const r of existing) {
    if (!r.stock_symbol) continue;
    const asset = baseOfTicker(r.stock_symbol);
    if (!holdings.has(asset)) holdings.set(asset, { ticker: r.stock_symbol.toUpperCase(), currency: r.currency.toUpperCase() });
  }

  // Cours historiques (USD) des actifs vus, et taux de change.
  const today = new Date().toISOString().slice(0, 10);
  const firstSeen = movementAssets(result.movements);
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
  const fiats = new Set<string>([normalizeToFiat(account.currency), 'USD', ...[...holdings.values()].map(h => normalizeToFiat(h.currency))]);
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

  await updateConnection(connection.id, { cursor: result.cursor });

  const notes = [...result.notes];
  if (normalized.unpriced.length > 0) notes.push(`Sans cours, non importé${normalized.unpriced.length > 1 ? 's' : ''} : ${normalized.unpriced.slice(0, 8).join(', ')}${normalized.unpriced.length > 8 ? '…' : ''}.`);
  if (openings.length > 0) notes.push('Historique incomplet côté source : un solde d\'ouverture a été ajouté au début.');
  if (match.incomingPrices.size + match.storedPrices.size > 0) notes.push('Transferts entre vos comptes reconnus : le prix de revient d\'origine est conservé.');
  return { status: 'ok', inserted, complete: result.complete, notes };
}

