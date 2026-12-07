// Contrôles de cohérence des lignes extraites, avant l'aperçu : on complète
// ce qui se déduit sans risque (montant = quantité × prix, date au format
// européen) et on n'invente rien (date absente → à saisir, jamais 1970).

import type { ImportNote, ProposedTransaction } from './types';

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validIso(y: number, m: number, d: number): string | null {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Date ISO à partir des écritures courantes (2026-03-05, 05/03/2026,
 * 05.03.26, 2026-03-05T10:12:00Z). Jour avant mois pour les formats à barres
 * (relevés français). Null si illisible ou hors 1990-2100 (1970-01-01 inclus).
 */
export function normalizeDate(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  const iso = ISO_RE.exec(value.slice(0, 10));
  if (iso) return validIso(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const eu = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/.exec(value.split(/[ T]/)[0]);
  if (eu) {
    const year = eu[3].length === 2 ? 2000 + Number(eu[3]) : Number(eu[3]);
    return validIso(year, Number(eu[2]), Number(eu[1]));
  }
  return null;
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

/** Complète et normalise les lignes ; les problèmes restants sont signalés en remarques. */
export function sanitizeRows(transactions: ProposedTransaction[]): { transactions: ProposedTransaction[]; notes: ImportNote[] } {
  const notes: ImportNote[] = [];
  let missingDates = 0;
  const rows = transactions.map((input, index): ProposedTransaction => {
    const tx: ProposedTransaction = { ...input };
    if (tx.currency) tx.currency = tx.currency.toUpperCase();
    if (tx.target_currency) tx.target_currency = tx.target_currency.toUpperCase();
    tx.fees = Math.abs(tx.fees ?? 0);
    if (Number.isFinite(tx.amount)) tx.amount = Math.abs(tx.amount);
    if (tx.quantity !== null && tx.quantity !== undefined) tx.quantity = Math.abs(tx.quantity) || null;
    if (tx.price_per_unit !== null && tx.price_per_unit !== undefined) tx.price_per_unit = Math.abs(tx.price_per_unit) || null;

    const date = normalizeDate(tx.date);
    if (!date) missingDates++;
    tx.date = date ?? '';

    // Achat / vente : les trois valeurs se déduisent l'une de l'autre.
    if (tx.type === 'BUY' || tx.type === 'SELL') {
      const q = tx.quantity ?? null;
      const p = tx.price_per_unit ?? null;
      if ((!tx.amount || tx.amount <= 0) && q && p) {
        tx.amount = round(q * p, 2);
        notes.push({ code: 'amount_computed', row: index, message: `Montant absent : calculé à partir de la quantité et du prix (${tx.amount}).` });
      } else if (!p && q && tx.amount > 0) {
        tx.price_per_unit = round(tx.amount / q, 6);
      } else if (!q && p && tx.amount > 0) {
        tx.quantity = round(tx.amount / p, 8);
      }
    }
    return tx;
  });
  if (missingDates > 0) {
    notes.push({
      code: 'date_missing',
      row: null,
      message: missingDates === 1 ? 'Une ligne n’a pas de date lisible : saisissez-la avant l’import.' : `${missingDates} lignes n’ont pas de date lisible : saisissez-les avant l’import.`,
    });
  }
  return { transactions: rows, notes };
}
