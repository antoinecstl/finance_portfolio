// Bitpanda : clé API en lecture seule (en-tête X-Api-Key). Ordres d'achat /
// vente, dépôts et retraits crypto, virements en monnaie.

import { fetchJson, outOfTime } from './http';
import { legsToMovements, type Leg } from '../swaps';
import { SyncUserError, type SourceContext, type SourceResult, type SyncSource } from '../types';

const API = 'https://api.bitpanda.com/v1';

interface Item<A> { id: string; attributes: A }
interface Page<A> { data: Array<Item<A>>; meta?: { next_cursor?: string | null } }

interface WalletAttrs { cryptocoin_id: string; cryptocoin_symbol: string }
interface FiatWalletAttrs { fiat_id: string; fiat_symbol: string }
interface Time { date_iso8601: string }
export interface TradeAttrs { status?: string; type: 'buy' | 'sell'; cryptocoin_id: string; fiat_id: string; amount_fiat: string; amount_cryptocoin: string; time: Time }
export interface WalletTxAttrs { type: string; status: string; in_or_out: 'incoming' | 'outgoing'; amount: string; fee?: string; cryptocoin_id: string; time: Time }
export interface FiatTxAttrs { type: string; status: string; in_or_out: 'incoming' | 'outgoing'; amount: string; fee?: string; fiat_id: string; time: Time }

async function all<A>(ctx: SourceContext, path: string): Promise<Array<Item<A>>> {
  const apiKey = ctx.credentials?.apiKey;
  if (!apiKey) throw new SyncUserError('Clé API Bitpanda manquante.', 'unauthorized');
  const items: Array<Item<A>> = [];
  let cursor: string | null = null;
  for (let page = 0; page < 500; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${API}${path}${sep}page_size=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res: Page<A> = await fetchJson<Page<A>>(ctx.fetch, { url, source: 'Bitpanda', init: { headers: { 'X-Api-Key': apiKey } } });
    items.push(...(res.data ?? []));
    cursor = res.meta?.next_cursor ?? null;
    if (!cursor || (res.data ?? []).length === 0) break;
    if (outOfTime(ctx.deadline)) throw new SyncUserError('Historique Bitpanda trop long à lire d\'un coup : relancez la synchronisation.', 'timeout');
  }
  return items;
}

const FIAT_FALLBACK: Record<string, string> = { '1': 'EUR', '2': 'USD', '3': 'CHF', '4': 'GBP' };

export function bitpandaLegs(
  coins: Map<string, string>,
  fiats: Map<string, string>,
  trades: Array<Item<TradeAttrs>>,
  walletTxs: Array<Item<WalletTxAttrs>>,
  fiatTxs: Array<Item<FiatTxAttrs>>,
  unknown: Set<string>,
): Leg[] {
  const legs: Leg[] = [];
  const fiatOf = (id: string) => fiats.get(id) ?? FIAT_FALLBACK[id];
  for (const t of trades) {
    const a = t.attributes;
    if (a.status && a.status !== 'finished') continue;
    const coin = coins.get(a.cryptocoin_id);
    const fiat = fiatOf(a.fiat_id);
    if (!coin || !fiat) {
      unknown.add(a.cryptocoin_id);
      continue;
    }
    const qty = Number(a.amount_cryptocoin);
    const value = Number(a.amount_fiat);
    const group = `trade:${t.id}`;
    legs.push({ group, id: t.id, date: a.time.date_iso8601, asset: coin, delta: a.type === 'buy' ? qty : -qty, description: a.type === 'buy' ? 'Achat Bitpanda' : 'Vente Bitpanda' });
    legs.push({ group, id: t.id, date: a.time.date_iso8601, asset: fiat, delta: a.type === 'buy' ? -value : value, description: a.type === 'buy' ? 'Achat Bitpanda' : 'Vente Bitpanda' });
  }
  for (const w of walletTxs) {
    const a = w.attributes;
    // Achats et ventes viennent des ordres ; ici, seuls les mouvements d'entrée et de sortie.
    if (a.status !== 'finished' || a.type === 'buy' || a.type === 'sell') continue;
    const coin = coins.get(a.cryptocoin_id);
    if (!coin) {
      unknown.add(a.cryptocoin_id);
      continue;
    }
    const qty = Number(a.amount);
    const fee = Number(a.fee) || 0;
    const incoming = a.in_or_out === 'incoming';
    legs.push({
      group: `wtx:${w.id}`, id: w.id, date: a.time.date_iso8601, asset: coin,
      delta: incoming ? qty : -qty,
      fee: !incoming && fee > 0 ? { asset: coin, quantity: fee } : null,
      reward: incoming && a.type !== 'deposit',
      description: incoming ? (a.type === 'deposit' ? 'Dépôt Bitpanda' : 'Bitpanda (récompense / bonus)') : 'Retrait Bitpanda',
    });
  }
  for (const f of fiatTxs) {
    const a = f.attributes;
    if (a.status !== 'finished' || (a.type !== 'deposit' && a.type !== 'withdrawal')) continue;
    const fiat = fiatOf(a.fiat_id);
    if (!fiat) continue;
    const amount = Number(a.amount);
    const fee = Number(a.fee) || 0;
    legs.push({ group: `ftx:${f.id}`, id: f.id, date: a.time.date_iso8601, asset: fiat, delta: a.type === 'deposit' ? amount : -amount, fee: fee > 0 ? { asset: fiat, quantity: fee } : null, description: a.type === 'deposit' ? 'Virement vers Bitpanda' : 'Virement depuis Bitpanda' });
  }
  return legs;
}

export const bitpandaSource: SyncSource = {
  kind: 'bitpanda',
  async fetchMovements(ctx): Promise<SourceResult> {
    const [wallets, fiatWallets] = await Promise.all([
      all<WalletAttrs>(ctx, '/wallets'),
      all<FiatWalletAttrs>(ctx, '/fiatwallets'),
    ]);
    const coins = new Map(wallets.map(w => [String(w.attributes.cryptocoin_id), w.attributes.cryptocoin_symbol]));
    const fiats = new Map(fiatWallets.map(w => [String(w.attributes.fiat_id), w.attributes.fiat_symbol]));
    const [trades, walletTxs, fiatTxs] = await Promise.all([
      all<TradeAttrs>(ctx, '/trades'),
      all<WalletTxAttrs>(ctx, '/wallets/transactions'),
      all<FiatTxAttrs>(ctx, '/fiatwallets/transactions'),
    ]);
    const unknown = new Set<string>();
    const movements = legsToMovements(bitpandaLegs(coins, fiats, trades, walletTxs, fiatTxs, unknown));
    const notes = unknown.size > 0 ? [`${unknown.size} actif${unknown.size > 1 ? 's' : ''} Bitpanda non reconnu${unknown.size > 1 ? 's' : ''} (actions, métaux…) ignoré${unknown.size > 1 ? 's' : ''}.`] : [];
    return { movements, cursor: {}, notes, complete: true };
  },
};
