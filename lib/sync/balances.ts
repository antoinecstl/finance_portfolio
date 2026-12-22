// Solde réel des portefeuilles (adresses publiques) : référence de la quantité
// détenue. Logique pure, sans réseau ni base.
//
// - Un actif déjà saisi à la main sur le compte n'est pas réimporté depuis
//   l'historique de la source (pas de doublon) : son historique et son prix de
//   revient restent ceux de l'utilisateur, le solde réel le recale.
// - Un actif peut avoir plusieurs lignes (BTC-EUR, BTC-USD) : c'est leur somme
//   qui est comparée au solde réel, chaque ligne gardant son prix de revient.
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

/**
 * Code d'un ticker de position sans sa devise de cotation ni le numéro que le
 * fournisseur ajoute en cas d'homonyme : « BTC-EUR » → « BTC », « UNI7083-USD » → « UNI ».
 */
export function baseOfTicker(ticker: string): string {
  return ticker.toUpperCase().replace(/-(USD|USDT|EUR|GBP|BTC|ETH)$/, '').replace(/([A-Z])\d{3,}$/, '$1');
}

/** Actif sous-jacent d'un ticker de position : « BTC-EUR » et « BTC-USD » → « BTC ». */
export function assetOfTicker(ticker: string): string {
  return normalizeAsset(baseOfTicker(ticker));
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

/** Ligne de position : un même actif peut en avoir plusieurs (BTC-EUR payé en EUR, BTC-USD payé en USDC). */
export interface PositionLine {
  ticker: string;
  currency: string;
}

const lineKey = (line: PositionLine) => `${line.ticker.toUpperCase()}:${line.currency.toUpperCase()}`;

/**
 * Répartit une baisse sur les lignes d'un actif, sans qu'aucune ne passe sous
 * zéro : la ligne principale d'abord, puis les plus grosses.
 */
function spreadDecrease(quantity: number, primary: PositionLine, held: Map<string, PositionLine & { quantity: number }>): Array<{ line: PositionLine; quantity: number }> {
  const first = lineKey(primary);
  const ordered = [...held.entries()]
    .filter(([, l]) => l.quantity > 0)
    .sort(([ka, a], [kb, b]) => Number(kb === first) - Number(ka === first) || b.quantity - a.quantity || ka.localeCompare(kb))
    .map(([, l]) => l);
  const out: Array<{ line: PositionLine; quantity: number }> = [];
  let left = quantity;
  for (const line of ordered) {
    if (left <= 1e-12) break;
    const taken = round(Math.min(left, line.quantity), 12);
    if (taken > 0) out.push({ line, quantity: taken });
    left = round(left - taken, 12);
  }
  return out;
}

export interface AdjustmentInput {
  /** Toutes les lignes du compte, historique de cette synchro compris. */
  rows: LedgerRow[];
  /** Actif → solde réel (somme des adresses du compte qui le portent). */
  targets: Map<string, number>;
  /** Ligne de position qui reçoit l'écart d'une crypto (ticker et devise) ; null si aucune. */
  lineFor: (asset: string) => PositionLine | null;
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
  const { cash } = accountTotals(input.rows);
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

    // Le solde réel porte sur l'actif, pas sur un ticker : toutes ses lignes
    // sont additionnées, hors ajustements déjà posés ce mois-ci.
    const ownRows = input.rows.filter(r => r.external_id === externalId || r.external_id?.startsWith(`${externalId}:`));
    // L'ajustement du mois garde sa ligne d'une synchro à l'autre.
    const primary = existing?.stock_symbol ? { ticker: existing.stock_symbol, currency: existing.currency } : input.lineFor(asset);
    if (!primary) {
      unpriced.push(asset);
      continue;
    }
    const held = new Map<string, PositionLine & { quantity: number }>();
    for (const r of input.rows) {
      const sign = quantitySign(r.type);
      if (!r.stock_symbol || sign === 0 || ownRows.includes(r) || assetOfTicker(r.stock_symbol) !== asset) continue;
      const line = { ticker: r.stock_symbol.toUpperCase(), currency: r.currency.toUpperCase() };
      const quantity = (held.get(lineKey(line))?.quantity ?? 0) + sign * (Number(r.quantity) || 0);
      held.set(lineKey(line), { ...line, quantity });
    }
    const total = [...held.values()].reduce((sum, l) => sum + l.quantity, 0);
    const want = round(target - total, 12);
    const price = input.priceOf(primary.ticker, primary.currency);
    // Écart négligeable (poussière, arrondi) : rien à ajuster.
    const negligible = Math.abs(want) <= Math.max(1e-10, Math.abs(target) * 1e-9) || (price != null && Math.abs(want) * price < 0.01);
    const parts = negligible ? [] : want > 0 ? [{ line: primary, quantity: want }] : spreadDecrease(-want, primary, held);
    const priced = parts.map(p => ({ ...p, price: input.priceOf(p.line.ticker, p.line.currency) }));
    if (priced.some(p => !p.price || !(p.price > 0))) {
      unpriced.push(asset);
      continue;
    }

    const kept = new Set<string>();
    for (const { line, quantity, price: unit } of priced) {
      const id = lineKey(line) === lineKey(primary) ? externalId : `${externalId}:${lineKey(line)}`;
      const type = want > 0 ? 'TRANSFER_IN' : 'TRANSFER_OUT';
      const current = byExternalId.get(id) ?? null;
      kept.add(id);
      // Rien n'a bougé depuis la dernière synchro : la ligne (et son prix de revient) reste telle quelle.
      if (current?.id && current.type === type && Math.abs((Number(current.quantity) || 0) - quantity) <= 1e-12) continue;
      const row: SyncedTransaction = {
        external_id: id,
        type,
        date: current?.date ?? input.date,
        time: current ? current.time : input.time,
        amount: round(quantity * unit!, 8),
        currency: line.currency.toUpperCase(),
        description,
        stock_symbol: line.ticker.toUpperCase(),
        quantity,
        price_per_unit: round(unit!, 10),
        target_amount: null,
        target_currency: null,
      };
      actions.push(current?.id ? { kind: 'update', asset, id: current.id, row } : { kind: 'insert', asset, row });
    }
    for (const r of ownRows) if (r.id && !kept.has(r.external_id as string)) actions.push({ kind: 'delete', asset, id: r.id });
  }
  return { actions, unpriced: unpriced.sort() };
}
