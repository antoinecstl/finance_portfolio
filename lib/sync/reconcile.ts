// Rapprochements de la synchro (logique pure) :
// - soldes d'ouverture quand l'historique de la source ne remonte pas au début
//   (sinon une vente ou un envoi ferait passer le solde sous zéro et la base
//   refuserait la synchro) ;
// - transferts entre comptes de l'utilisateur : l'envoi d'un compte et la
//   réception sur un autre (même actif, quantité à 2 % près, ±2 jours) sont
//   rapprochés, la réception reprend le prix de revient du compte d'origine.

import { compareTransactionSequence } from '../transaction-ordering';
import { quantityDirection } from '../transaction-kinds';
import type { TransactionType } from '../types';
import type { SyncedTransaction } from './types';

/** Transaction déjà en base (champs utiles au rapprochement). */
export interface StoredTransaction {
  id: string;
  account_id: string;
  type: TransactionType;
  date: string;
  time: string | null;
  created_at?: string | null;
  amount: number;
  currency: string;
  stock_symbol: string | null;
  quantity: number | null;
  price_per_unit: number | null;
  target_amount: number | null;
  target_currency: string | null;
}

const CASH_EPSILON = 0.005;
const SHARE_EPSILON = 0.000001;
const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

type Seq = {
  id: string;
  type: TransactionType;
  date: string;
  time: string | null;
  created_at: string;
  amount: number;
  currency: string;
  stock_symbol: string | null;
  quantity: number | null;
  price_per_unit: number | null;
  target_amount: number | null;
  target_currency: string | null;
  incoming: boolean;
};

function cashEffect(type: TransactionType): 1 | -1 | 0 {
  if (type === 'DEPOSIT' || type === 'DIVIDEND' || type === 'INTEREST' || type === 'SELL') return 1;
  if (type === 'WITHDRAWAL' || type === 'BUY' || type === 'FEE' || type === 'CONVERSION') return -1;
  return 0;
}

export interface OpeningContext {
  /** Préfixe des identifiants d'origine de la connexion. */
  source: string;
  label: string;
  /** Cours d'un ticker de position à une date, dans une devise ; null si inconnu. */
  priceAt: (ticker: string, date: string, currency: string) => number | null;
}

/**
 * Ajoute, avant les opérations synchronisées, les soldes d'ouverture qui
 * manquent pour que le compte ne passe jamais sous zéro (cash par devise,
 * quantité par titre), en rejouant l'existant et le nouveau dans l'ordre de
 * la base. Les nouvelles lignes sont rendues dans l'ordre chronologique.
 */
export function withOpeningBalances(
  existing: StoredTransaction[],
  incoming: SyncedTransaction[],
  ctx: OpeningContext,
): { transactions: SyncedTransaction[]; openings: SyncedTransaction[] } {
  // Les lignes nouvelles passent après l'existant à heure égale (créées après).
  const seq: Seq[] = [
    ...existing.map(t => ({ ...t, created_at: t.created_at ?? '', incoming: false })),
    ...incoming.map((t, i) => ({ ...t, id: `~${String(i).padStart(6, '0')}`, created_at: '~', incoming: true })),
  ].sort(compareTransactionSequence);

  const cash = new Map<string, number>();
  const shares = new Map<string, number>();
  const cashLow = new Map<string, { deficit: number; first: Seq }>();
  const shareLow = new Map<string, { deficit: number; first: Seq; currency: string; price: number | null }>();
  const firstIncoming = new Map<string, Seq>();

  for (const tx of seq) {
    if (tx.stock_symbol && quantityDirection(tx.type) !== 0) {
      const symbol = tx.stock_symbol.toUpperCase();
      const key = `s:${symbol}`;
      if (tx.incoming && !firstIncoming.has(key)) firstIncoming.set(key, tx);
      const next = (shares.get(symbol) ?? 0) + quantityDirection(tx.type) * (Number(tx.quantity) || 0);
      shares.set(symbol, next);
      if (next < -SHARE_EPSILON) {
        const low = shareLow.get(symbol);
        if (!low || -next > low.deficit) {
          const first = firstIncoming.get(key) ?? tx;
          shareLow.set(symbol, { deficit: -next, first, currency: tx.currency, price: Number(tx.price_per_unit) || null });
        }
      }
    }

    const effect = cashEffect(tx.type);
    if (effect !== 0) {
      const currency = tx.currency.toUpperCase();
      const key = `c:${currency}`;
      if (tx.incoming && !firstIncoming.has(key)) firstIncoming.set(key, tx);
      const next = (cash.get(currency) ?? 0) + effect * (Number(tx.amount) || 0);
      cash.set(currency, next);
      if (next < -CASH_EPSILON) {
        const low = cashLow.get(currency);
        if (!low || -next > low.deficit) cashLow.set(currency, { deficit: -next, first: firstIncoming.get(key) ?? tx });
      }
    }
    if (tx.type === 'CONVERSION' && tx.target_currency) {
      const target = tx.target_currency.toUpperCase();
      if (tx.incoming && !firstIncoming.has(`c:${target}`)) firstIncoming.set(`c:${target}`, tx);
      cash.set(target, (cash.get(target) ?? 0) + (Number(tx.target_amount) || 0));
    }
  }

  const openings: SyncedTransaction[] = [];
  for (const [currency, low] of cashLow) {
    const amount = round(low.deficit, 8);
    openings.push({
      external_id: `${ctx.source}:opening:${currency}:${low.first.date}:${amount}`.slice(0, 200),
      type: 'DEPOSIT',
      date: low.first.date,
      time: '00:00:00',
      amount,
      currency,
      description: `Solde d'ouverture ${ctx.label} (historique antérieur non fourni par la source)`,
      stock_symbol: null,
      quantity: null,
      price_per_unit: null,
      target_amount: null,
      target_currency: null,
    });
  }
  for (const [symbol, low] of shareLow) {
    const quantity = round(low.deficit, 12);
    const price = ctx.priceAt(symbol, low.first.date, low.currency) || low.price || Number(low.first.price_per_unit) || 0;
    if (!(price > 0)) continue; // sans cours, l'insertion échouera et sera signalée
    openings.push({
      external_id: `${ctx.source}:opening:${symbol}:${low.first.date}:${quantity}`.slice(0, 200),
      type: 'TRANSFER_IN',
      date: low.first.date,
      time: '00:00:00',
      amount: round(quantity * price, 8),
      currency: low.currency,
      description: `Solde d'ouverture ${ctx.label} (historique antérieur non fourni par la source)`,
      stock_symbol: symbol,
      quantity,
      price_per_unit: round(price, 10),
      target_amount: null,
      target_currency: null,
    });
  }

  return { transactions: orderForInsert([...openings, ...incoming]), openings };
}

/** Entrées avant sorties quand deux opérations tombent à la même seconde. */
function tieRank(type: TransactionType): number {
  if (type === 'DEPOSIT' || type === 'TRANSFER_IN' || type === 'INTEREST' || type === 'SELL' || type === 'DIVIDEND') return 0;
  if (type === 'CONVERSION') return 1;
  return 2;
}

/**
 * Ordre chronologique d'insertion, et heures rendues distinctes : deux
 * opérations du même bloc portent la même heure à la seconde ; la base les
 * départagerait au hasard (même instant de création), une sortie pouvant
 * alors passer avant l'entrée qui la finance. Les égalités reçoivent un
 * décalage d'une microseconde, entrées d'abord.
 */
export function orderForInsert(rows: SyncedTransaction[]): SyncedTransaction[] {
  const ordered = rows
    .map((t, i) => ({ type: t.type, date: t.date, time: t.time, id: `${tieRank(t.type)}${String(i).padStart(7, '0')}`, created_at: '', index: i }))
    .sort(compareTransactionSequence)
    .map(k => rows[k.index]);
  let previous = '';
  let offset = 0;
  return ordered.map(t => {
    if (!t.time) {
      previous = '';
      return t;
    }
    const base = t.time.slice(0, 8);
    const key = `${t.date} ${base}`;
    offset = key === previous ? offset + 1 : 0;
    previous = key;
    return offset === 0 || offset > 999_999 ? t : { ...t, time: `${base}.${String(offset).padStart(6, '0')}` };
  });
}

// ── Transferts entre comptes de l'utilisateur ──────────────────────────────

const DAY = 86_400_000;
const QTY_TOLERANCE = 0.02;
const DATE_TOLERANCE_DAYS = 2;

function baseAsset(symbol: string): string {
  return symbol.toUpperCase().replace(/-(USD|USDT|EUR|GBP|BTC|ETH)$/, '');
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY;
}

/**
 * Prix de revient unitaire d'un titre sur un compte juste avant une date
 * (coût moyen pondéré : achats et transferts entrants ajoutent, ventes et
 * transferts sortants retirent au coût moyen).
 */
export function averageCostBefore(transactions: StoredTransaction[], symbol: string, currency: string, date: string, stopAtId?: string): number | null {
  const ordered = [...transactions]
    .filter(t => t.stock_symbol?.toUpperCase() === symbol.toUpperCase() && t.currency.toUpperCase() === currency.toUpperCase())
    .map(t => ({ ...t, created_at: t.created_at ?? '' }))
    .sort(compareTransactionSequence);
  let qty = 0;
  let cost = 0;
  for (const t of ordered) {
    if (t.date > date || t.id === stopAtId) break;
    const q = Number(t.quantity) || 0;
    if (t.type === 'BUY') {
      qty += q;
      cost += Number(t.amount) || 0;
    } else if (t.type === 'TRANSFER_IN') {
      qty += q;
      cost += q * (Number(t.price_per_unit) || 0);
    } else if (t.type === 'SELL' || t.type === 'TRANSFER_OUT') {
      if (qty > 0) cost -= cost * Math.min(1, q / qty);
      qty = Math.max(0, qty - q);
    }
  }
  return qty > 0 && cost > 0 ? cost / qty : null;
}

export interface TransferMatch {
  /** Réception synchronisée (index dans `incoming`) → nouveau prix de revient. */
  incomingPrices: Map<number, number>;
  /** Réceptions déjà en base sur un autre compte → nouveau prix de revient. */
  storedPrices: Map<string, number>;
}

/**
 * Rapproche les transferts de la synchro avec ceux des autres comptes de
 * l'utilisateur. `others` : transactions des autres comptes (toutes, pour
 * calculer les prix de revient).
 */
export function matchInternalTransfers(incoming: SyncedTransaction[], accountId: string, ownExisting: StoredTransaction[], others: StoredTransaction[]): TransferMatch {
  const incomingPrices = new Map<number, number>();
  const storedPrices = new Map<string, number>();
  const used = new Set<string>();
  const byAccount = new Map<string, StoredTransaction[]>();
  for (const t of others) {
    if (t.account_id === accountId) continue;
    const list = byAccount.get(t.account_id) ?? [];
    list.push(t);
    byAccount.set(t.account_id, list);
  }

  const close = (a: { quantity: number | null; date: string; stock_symbol: string | null }, b: { quantity: number | null; date: string; stock_symbol: string | null }) => {
    if (!a.stock_symbol || !b.stock_symbol || baseAsset(a.stock_symbol) !== baseAsset(b.stock_symbol)) return false;
    const qa = Number(a.quantity) || 0;
    const qb = Number(b.quantity) || 0;
    if (!(qa > 0) || !(qb > 0)) return false;
    return Math.abs(qa - qb) / Math.max(qa, qb) <= QTY_TOLERANCE && daysBetween(a.date, b.date) <= DATE_TOLERANCE_DAYS;
  };

  incoming.forEach((tx, index) => {
    if (tx.type === 'TRANSFER_IN') {
      // Réception ici, envoi depuis un autre compte : on reprend son prix de revient.
      for (const list of byAccount.values()) {
        const out = list.find(o => o.type === 'TRANSFER_OUT' && !used.has(o.id) && close(o, tx));
        if (!out || !out.stock_symbol) continue;
        const pru = averageCostBefore(list, out.stock_symbol, out.currency, out.date, out.id);
        used.add(out.id);
        if (pru && out.currency.toUpperCase() === tx.currency.toUpperCase()) incomingPrices.set(index, round(pru, 10));
        return;
      }
    } else if (tx.type === 'TRANSFER_OUT') {
      // Envoi d'ici vers un autre compte déjà synchronisé : la réception reprend notre prix de revient.
      for (const list of byAccount.values()) {
        const received = list.find(o => o.type === 'TRANSFER_IN' && !used.has(o.id) && close(o, tx));
        if (!received || !tx.stock_symbol) continue;
        used.add(received.id);
        const ownWithNew = [
          ...ownExisting,
          ...incoming.slice(0, index).map((t, i) => ({ ...t, id: `new-${i}`, account_id: accountId })),
        ];
        const pru = averageCostBefore(ownWithNew, tx.stock_symbol, tx.currency, tx.date);
        if (pru && received.currency.toUpperCase() === tx.currency.toUpperCase()) storedPrices.set(received.id, round(pru, 10));
        return;
      }
    }
  });

  return { incomingPrices, storedPrices };
}
