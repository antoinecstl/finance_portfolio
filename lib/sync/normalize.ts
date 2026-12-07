// Mouvements bruts d'une source → transactions Fi-Hub (logique pure).
//
// - Monnaies fiat et stables : cash du compte (dépôt, retrait, conversion).
// - Cryptos : positions au ticker « -USD » ; réception / envoi = transfert,
//   valorisé au cours du jour ; échange contre une monnaie = achat / vente ;
//   échange crypto contre crypto = vente puis achat, au cours du jour.
// - Frais : en monnaie → ligne de frais ; en crypto → sortie de la quantité.
// Chaque ligne porte un identifiant d'origine stable (insertion sans doublon).

import { cryptoTicker, isCashAsset, normalizeAsset } from './assets';
import type { RawMovement, SyncedTransaction } from './types';

export interface NormalizeContext {
  /** Préfixe des identifiants d'origine (ex. « kraken », « btc:bc1q… »). */
  source: string;
  /** Libellé lisible de la source (« Ledger · Bitcoin », « Binance »). */
  label: string;
  accountCurrency: string;
  /**
   * Positions crypto déjà suivies sur le compte, par actif (« BTC ») : ticker
   * et devise en usage, repris pour ne pas dédoubler une ligne (BTC-EUR saisi
   * à la main reste BTC-EUR).
   */
  holdings: Map<string, Holding>;
  /** Ticker de valorisation d'une nouvelle ligne (défaut : « BTC-USD »). */
  tickerFor?: (asset: string) => string;
  /** Cours d'un actif à une date, dans une devise ; null si inconnu. */
  priceAt: (asset: string, date: string, currency: string) => number | null;
}

export interface Holding {
  ticker: string;
  currency: string;
}

export interface NormalizeResult {
  transactions: SyncedTransaction[];
  /** Actifs ignorés faute de cours (jetons inconnus). */
  unpriced: string[];
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

function splitDate(iso: string): { date: string; time: string | null } {
  const date = iso.slice(0, 10);
  const time = /T(\d{2}:\d{2}:\d{2})/.exec(iso)?.[1] ?? null;
  return { date, time };
}

export function normalizeMovements(movements: RawMovement[], ctx: NormalizeContext): NormalizeResult {
  const out: SyncedTransaction[] = [];
  const unpriced = new Set<string>();
  const holdings = new Map(ctx.holdings);
  const sorted = [...movements].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  /** Ligne d'une crypto : celle déjà suivie sur le compte, sinon ticker « -USD » dans la devise proposée. */
  const holding = (asset: string, proposedCurrency: string): Holding => {
    const code = normalizeAsset(asset);
    const known = holdings.get(code);
    if (known) return known;
    const created = { ticker: ctx.tickerFor?.(code) ?? cryptoTicker(code), currency: proposedCurrency };
    holdings.set(code, created);
    return created;
  };

  const push = (row: Omit<SyncedTransaction, 'description' | 'time' | 'date' | 'target_amount' | 'target_currency'> & Partial<SyncedTransaction> & { iso: string }) => {
    const { iso, ...rest } = row;
    const { date, time } = splitDate(iso);
    out.push({
      date,
      time,
      target_amount: null,
      target_currency: null,
      ...rest,
      description: (rest.description ?? '').slice(0, 500),
      external_id: `${ctx.source}:${rest.external_id}`.slice(0, 200),
    });
  };

  /** Sortie ou entrée d'une crypto au cours du jour (transfert, récompense, frais). */
  const cryptoMove = (direction: 'in' | 'out', asset: string, quantity: number, iso: string, id: string, description: string) => {
    if (!(quantity > 0)) return;
    const { ticker, currency } = holding(asset, ctx.accountCurrency);
    const price = ctx.priceAt(asset, iso.slice(0, 10), currency);
    if (!price || price <= 0) {
      unpriced.add(normalizeAsset(asset));
      return;
    }
    push({
      external_id: id,
      iso,
      type: direction === 'in' ? 'TRANSFER_IN' : 'TRANSFER_OUT',
      stock_symbol: ticker,
      quantity: round(quantity, 12),
      price_per_unit: round(price, 10),
      amount: round(quantity * price, 8),
      currency,
      description,
    });
  };

  /**
   * Achat / vente d'une crypto dont la ligne est suivie dans une autre devise
   * que celle du paiement : le cash bouge dans la devise payée (dépense ou
   * recette), la quantité bouge par un transfert au cours du jour dans la
   * devise de la ligne.
   */
  const tradeInOtherCurrency = (m: Extract<RawMovement, { kind: 'trade' }>, asset: string, ticker: string, currency: string) => {
    const quote = normalizeAsset(m.quoteAsset);
    const price = ctx.priceAt(asset, m.date.slice(0, 10), currency);
    if (!price || price <= 0) {
      unpriced.add(normalizeAsset(asset));
      return;
    }
    const description = m.description ?? `${m.side === 'buy' ? 'Achat' : 'Vente'} ${ctx.label}`;
    push({
      external_id: `${m.id}:cash`,
      iso: m.date,
      type: m.side === 'buy' ? 'WITHDRAWAL' : 'DEPOSIT',
      amount: round(m.quoteQuantity, 8),
      currency: quote,
      stock_symbol: null,
      quantity: null,
      price_per_unit: null,
      description,
    });
    push({
      external_id: `${m.id}:qty`,
      iso: m.date,
      type: m.side === 'buy' ? 'TRANSFER_IN' : 'TRANSFER_OUT',
      stock_symbol: ticker,
      quantity: round(m.quantity, 12),
      price_per_unit: round(price, 10),
      amount: round(m.quantity * price, 8),
      currency,
      description,
    });
  };

  const fee = (m: RawMovement, iso: string, baseId: string) => {
    if (!m.fee || !(m.fee.quantity > 0)) return;
    const asset = normalizeAsset(m.fee.asset);
    if (isCashAsset(asset)) {
      push({ external_id: `${baseId}:fee`, iso, type: 'FEE', amount: round(m.fee.quantity, 8), currency: asset, stock_symbol: null, quantity: null, price_per_unit: null, description: `Frais ${ctx.label}` });
    } else {
      cryptoMove('out', asset, m.fee.quantity, iso, `${baseId}:fee`, `Frais de réseau ${ctx.label}`);
    }
  };

  for (const m of sorted) {
    if (m.kind === 'in' || m.kind === 'out') {
      const asset = normalizeAsset(m.asset);
      if (!(m.quantity > 0)) {
        fee(m, m.date, m.id); // envoi à soi-même : seuls les frais comptent
        continue;
      }
      if (isCashAsset(asset)) {
        push({
          external_id: m.id,
          iso: m.date,
          type: m.kind === 'in' ? (m.reward ? 'INTEREST' : 'DEPOSIT') : 'WITHDRAWAL',
          amount: round(m.quantity, 8),
          currency: asset,
          stock_symbol: null,
          quantity: null,
          price_per_unit: null,
          description: m.description ?? (m.kind === 'in' ? `Réception ${ctx.label}` : `Envoi ${ctx.label}`),
        });
      } else {
        const description = m.description ?? (m.reward ? `Récompense ${ctx.label}` : m.kind === 'in' ? `Réception ${ctx.label}` : `Envoi ${ctx.label}`);
        cryptoMove(m.kind, asset, m.quantity, m.date, m.id, description);
      }
      fee(m, m.date, m.id);
      continue;
    }

    // Échange.
    if (m.kind !== 'trade') continue;
    const asset = normalizeAsset(m.asset);
    const quote = normalizeAsset(m.quoteAsset);
    if (!(m.quantity > 0) || !(m.quoteQuantity > 0)) continue;
    const description = m.description ?? `${m.side === 'buy' ? 'Achat' : 'Vente'} ${ctx.label}`;

    if (isCashAsset(asset) && isCashAsset(quote)) {
      // Monnaie contre monnaie : conversion (débit de ce qui sort, crédit de ce qui entre).
      const [from, fromQty, to, toQty] = m.side === 'buy' ? [quote, m.quoteQuantity, asset, m.quantity] : [asset, m.quantity, quote, m.quoteQuantity];
      push({ external_id: m.id, iso: m.date, type: 'CONVERSION', amount: round(fromQty, 8), currency: from, target_amount: round(toQty, 8), target_currency: to, stock_symbol: null, quantity: null, price_per_unit: null, description: `Conversion ${from} → ${to}` });
    } else if (isCashAsset(quote)) {
      // Crypto contre monnaie : achat ou vente payé dans cette monnaie.
      const { ticker, currency } = holding(asset, quote);
      if (currency !== quote) {
        // Ligne suivie dans une autre devise : l'achat reste payé en `quote`, la ligne garde sa devise.
        tradeInOtherCurrency(m, asset, ticker, currency);
        fee(m, m.date, m.id);
        continue;
      }
      push({
        external_id: m.id,
        iso: m.date,
        type: m.side === 'buy' ? 'BUY' : 'SELL',
        stock_symbol: ticker,
        quantity: round(m.quantity, 12),
        price_per_unit: round(m.quoteQuantity / m.quantity, 10),
        amount: round(m.quoteQuantity, 8),
        currency: quote,
        description,
      });
    } else if (isCashAsset(asset)) {
      // Monnaie achetée contre une crypto : c'est une vente de la crypto.
      const { ticker, currency } = holding(quote, asset);
      if (currency !== asset) {
        tradeInOtherCurrency({ ...m, side: m.side === 'buy' ? 'sell' : 'buy', asset: quote, quantity: m.quoteQuantity, quoteAsset: asset, quoteQuantity: m.quantity }, quote, ticker, currency);
        fee(m, m.date, m.id);
        continue;
      }
      push({
        external_id: m.id,
        iso: m.date,
        type: m.side === 'buy' ? 'SELL' : 'BUY',
        stock_symbol: ticker,
        quantity: round(m.quoteQuantity, 12),
        price_per_unit: round(m.quantity / m.quoteQuantity, 10),
        amount: round(m.quantity, 8),
        currency: asset,
        description,
      });
    } else {
      // Crypto contre crypto : vente de ce qui sort, achat de ce qui entre, au cours du jour en USD.
      const [outAsset, outQty, inAsset, inQty] = m.side === 'buy' ? [quote, m.quoteQuantity, asset, m.quantity] : [asset, m.quantity, quote, m.quoteQuantity];
      const usdPrice = ctx.priceAt(outAsset, m.date.slice(0, 10), 'USD');
      if (!usdPrice) {
        unpriced.add(outAsset);
      } else {
        const value = round(outQty * usdPrice, 8);
        const { ticker: outTicker, currency: outCurrency } = holding(outAsset, 'USD');
        const { ticker: inTicker, currency: inCurrency } = holding(inAsset, 'USD');
        // Le cash intermédiaire doit rester dans une même devise ; sinon, transferts au cours du jour.
        if (outCurrency === inCurrency) {
          push({ external_id: `${m.id}:sell`, iso: m.date, type: 'SELL', stock_symbol: outTicker, quantity: round(outQty, 12), price_per_unit: round(usdPrice, 10), amount: value, currency: outCurrency, description: `Échange ${outAsset} → ${inAsset} ${ctx.label}` });
          push({ external_id: `${m.id}:buy`, iso: m.date, type: 'BUY', stock_symbol: inTicker, quantity: round(inQty, 12), price_per_unit: round(value / inQty, 10), amount: value, currency: inCurrency, description: `Échange ${outAsset} → ${inAsset} ${ctx.label}` });
        } else {
          cryptoMove('out', outAsset, outQty, m.date, `${m.id}:out`, `Échange ${outAsset} → ${inAsset} ${ctx.label}`);
          cryptoMove('in', inAsset, inQty, m.date, `${m.id}:in`, `Échange ${outAsset} → ${inAsset} ${ctx.label}`);
        }
      }
    }
    fee(m, m.date, m.id);
  }

  return { transactions: out, unpriced: [...unpriced].sort() };
}
