// Solde réel des portefeuilles (adresses publiques) : référence de la quantité
// détenue. Logique pure, sans réseau ni base.
//
// - Un actif déjà saisi à la main sur le compte n'est pas réimporté depuis
//   l'historique de la source (pas de doublon) : son historique et son prix de
//   revient restent ceux de l'utilisateur, le solde réel le recale.
// - Après l'historique, une ligne d'ajustement par actif et par mois rapproche
//   la quantité du compte du solde réel (frais oubliés, rendement d'un jeton à
//   quantité croissante comme le stETH, historique incomplet). Elle est mise à
//   jour à chaque synchro du mois, puis une nouvelle ligne le mois suivant :
//   aucune accumulation de petites lignes.

import { isCashAsset, normalizeAsset } from './assets';
import type { SyncedTransaction } from './types';

/** Champs d'une ligne utiles au calcul des quantités. */
export interface LedgerRow {
  id?: string;
  type: string;
  date: string;
  time: string | null;
  amount: number;
  currency: string;
  stock_symbol: string | null;
  quantity: number | null;
  target_amount: number | null;
  target_currency: string | null;
  external_id?: string | null;
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

/** Actif d'un ticker de position : « STETH-USD » → « STETH ». */
export function assetOfTicker(ticker: string): string {
  return normalizeAsset(ticker.toUpperCase().replace(/-(USD|USDT|EUR|GBP|BTC|ETH)$/, ''));
}

function quantitySign(type: string): 1 | -1 | 0 {
  if (type === 'BUY' || type === 'TRANSFER_IN') return 1;
  if (type === 'SELL' || type === 'TRANSFER_OUT') return -1;
  return 0;
}

function cashSign(type: string): 1 | -1 | 0 {
  if (type === 'DEPOSIT' || type === 'DIVIDEND' || type === 'INTEREST' || type === 'SELL') return 1;
  if (type === 'WITHDRAWAL' || type === 'BUY' || type === 'FEE' || type === 'CONVERSION') return -1;
  return 0;
}

/** Quantité par ticker et cash par devise, en fin de compte. */
export function accountTotals(rows: LedgerRow[]): { shares: Map<string, number>; cash: Map<string, number> } {
  const shares = new Map<string, number>();
  const cash = new Map<string, number>();
  for (const r of rows) {
    const q = quantitySign(r.type);
    if (r.stock_symbol && q !== 0) {
      const t = r.stock_symbol.toUpperCase();
      shares.set(t, (shares.get(t) ?? 0) + q * (Number(r.quantity) || 0));
    }
    const c = cashSign(r.type);
    if (c !== 0) {
      const cur = r.currency.toUpperCase();
      cash.set(cur, (cash.get(cur) ?? 0) + c * (Number(r.amount) || 0));
    }
    if (r.type === 'CONVERSION' && r.target_currency) {
      const cur = r.target_currency.toUpperCase();
      cash.set(cur, (cash.get(cur) ?? 0) + (Number(r.target_amount) || 0));
    }
  }
  return { shares, cash };
}

/** Actifs touchés par une ligne : titre, cash de la ligne (hors transfert), devise cible. */
export function assetsOfRow(r: Pick<LedgerRow, 'type' | 'currency' | 'stock_symbol' | 'target_currency'>): string[] {
  const out: string[] = [];
  if (r.stock_symbol) out.push(assetOfTicker(r.stock_symbol));
  if (cashSign(r.type) !== 0) out.push(normalizeAsset(r.currency));
  if (r.type === 'CONVERSION' && r.target_currency) out.push(normalizeAsset(r.target_currency));
  return out;
}

/**
 * Retire de l'historique importé les lignes qui touchent un actif déjà saisi
 * à la main sur le compte, quand cet actif est recalé sur le solde réel.
 */
export function dropManuallyTracked(
  incoming: SyncedTransaction[],
  manualRows: LedgerRow[],
  reconciled: Set<string>,
): { kept: SyncedTransaction[]; skippedAssets: string[] } {
  const manual = new Set<string>();
  for (const r of manualRows) for (const a of assetsOfRow(r)) if (reconciled.has(a)) manual.add(a);
  if (manual.size === 0) return { kept: incoming, skippedAssets: [] };
  const kept = incoming.filter(t => !assetsOfRow(t).some(a => manual.has(a)));
  return { kept, skippedAssets: [...manual].sort() };
}

export interface AdjustmentInput {
  /** Toutes les lignes du compte, historique de cette synchro compris. */
  rows: LedgerRow[];
  /** Actif → solde réel (somme des adresses du compte qui le portent). */
  targets: Map<string, number>;
  /** Ligne de position d'une crypto (ticker et devise) ; null si aucune. */
  lineFor: (asset: string) => { ticker: string; currency: string } | null;
  /** Cours du jour d'un ticker dans une devise ; null si inconnu. */
  priceOf: (ticker: string, currency: string) => number | null;
  /** Identifiant d'origine de la ligne d'ajustement du mois pour un actif. */
  adjustmentId: (asset: string) => string;
  date: string;
  time: string;
  label: string;
}

export type AdjustmentAction =
  | { kind: 'insert'; asset: string; row: SyncedTransaction }
  | { kind: 'update'; asset: string; id: string; row: SyncedTransaction }
  | { kind: 'delete'; asset: string; id: string };

/**
 * Ajustements pour que chaque actif du compte égale son solde réel. La ligne
 * du mois déjà en base est mise à jour (ou retirée si elle n'a plus lieu
 * d'être) plutôt que doublée.
 */
export function planBalanceAdjustments(input: AdjustmentInput): { actions: AdjustmentAction[]; unpriced: string[] } {
  const actions: AdjustmentAction[] = [];
  const unpriced: string[] = [];
  const { shares, cash } = accountTotals(input.rows);
  const byExternalId = new Map(input.rows.filter(r => r.external_id).map(r => [r.external_id as string, r]));
  const description = `Ajustement au solde réel ${input.label}`.trim();

  for (const [rawAsset, target] of input.targets) {
    const asset = normalizeAsset(rawAsset);
    if (!(target >= 0)) continue;
    const externalId = input.adjustmentId(asset);
    const existing = byExternalId.get(externalId) ?? null;

    if (isCashAsset(asset)) {
      const current = cash.get(asset) ?? 0;
      const own = existing ? cashSign(existing.type) * (Number(existing.amount) || 0) : 0;
      const want = round(target - (current - own), 8);
      if (Math.abs(want) < 0.005) {
        if (existing?.id) actions.push({ kind: 'delete', asset, id: existing.id });
        continue;
      }
      const row: SyncedTransaction = {
        external_id: externalId,
        type: want > 0 ? 'DEPOSIT' : 'WITHDRAWAL',
        date: existing?.date ?? input.date,
        time: existing ? existing.time : input.time,
        amount: Math.abs(want),
        currency: asset,
        description,
        stock_symbol: null,
        quantity: null,
        price_per_unit: null,
        target_amount: null,
        target_currency: null,
      };
      actions.push(existing?.id ? { kind: 'update', asset, id: existing.id, row } : { kind: 'insert', asset, row });
      continue;
    }

    const line = input.lineFor(asset);
    if (!line) {
      unpriced.push(asset);
      continue;
    }
    const current = shares.get(line.ticker.toUpperCase()) ?? 0;
    const own = existing ? quantitySign(existing.type) * (Number(existing.quantity) || 0) : 0;
    const want = round(target - (current - own), 12);
    const price = input.priceOf(line.ticker, line.currency);
    // Écart négligeable (poussière, arrondi) : rien à ajuster.
    const negligible = Math.abs(want) <= Math.max(1e-10, Math.abs(target) * 1e-9) || (price != null && Math.abs(want) * price < 0.01);
    if (negligible) {
      if (existing?.id) actions.push({ kind: 'delete', asset, id: existing.id });
      continue;
    }
    if (!price || !(price > 0)) {
      unpriced.push(asset);
      continue;
    }
    const quantity = Math.abs(want);
    const row: SyncedTransaction = {
      external_id: externalId,
      type: want > 0 ? 'TRANSFER_IN' : 'TRANSFER_OUT',
      date: existing?.date ?? input.date,
      time: existing ? existing.time : input.time,
      amount: round(quantity * price, 8),
      currency: line.currency,
      description,
      stock_symbol: line.ticker.toUpperCase(),
      quantity,
      price_per_unit: round(price, 10),
      target_amount: null,
      target_currency: null,
    };
    actions.push(existing?.id ? { kind: 'update', asset, id: existing.id, row } : { kind: 'insert', asset, row });
  }
  return { actions, unpriced: unpriced.sort() };
}
