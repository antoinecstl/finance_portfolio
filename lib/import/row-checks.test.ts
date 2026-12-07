import { describe, expect, it } from 'vitest';
import { normalizeDate, sanitizeRows } from './row-checks';
import type { ProposedTransaction } from './types';

describe('normalizeDate', () => {
  it('lit les écritures courantes, jour avant mois', () => {
    expect(normalizeDate('2026-03-05')).toBe('2026-03-05');
    expect(normalizeDate('2026-03-05T10:12:00Z')).toBe('2026-03-05');
    expect(normalizeDate('05/03/2026')).toBe('2026-03-05');
    expect(normalizeDate('5.3.26')).toBe('2026-03-05');
    expect(normalizeDate('05-03-26 14:02')).toBe('2026-03-05');
  });

  it('refuse les dates inventées ou impossibles', () => {
    expect(normalizeDate('1970-01-01')).toBeNull();
    expect(normalizeDate('2026-02-30')).toBeNull();
    expect(normalizeDate('')).toBeNull();
    expect(normalizeDate(null)).toBeNull();
    expect(normalizeDate('hier')).toBeNull();
  });
});

describe('sanitizeRows', () => {
  const tx = (patch: Partial<ProposedTransaction>): ProposedTransaction => ({ type: 'BUY', amount: 0, fees: 0, description: '', date: '2026-01-05', ...patch });

  it('déduit montant, prix ou quantité, valeurs absolues', () => {
    const { transactions, notes } = sanitizeRows([
      tx({ amount: 0, quantity: 3, price_per_unit: 12.5 }),
      tx({ amount: 100, quantity: 4, price_per_unit: null }),
      tx({ type: 'SELL', amount: -50, quantity: -2, price_per_unit: null, fees: -1 }),
      tx({ amount: 90, quantity: null, price_per_unit: 30, currency: 'eur' }),
    ]);
    expect(transactions.map((t) => [t.amount, t.quantity, t.price_per_unit, t.fees])).toEqual([
      [37.5, 3, 12.5, 0],
      [100, 4, 25, 0],
      [50, 2, 25, 1],
      [90, 3, 30, 0],
    ]);
    expect(transactions[3].currency).toBe('EUR');
    expect(notes.map((n) => n.code)).toEqual(['amount_computed']);
  });

  it('vide une date absente ou fictive et le signale une fois', () => {
    const { transactions, notes } = sanitizeRows([tx({ date: '1970-01-01', amount: 10 }), tx({ date: '', amount: 10 }), tx({ date: '03/01/2026', amount: 10 })]);
    expect(transactions.map((t) => t.date)).toEqual(['', '', '2026-01-03']);
    expect(notes).toEqual([{ code: 'date_missing', row: null, message: '2 lignes n’ont pas de date lisible : saisissez-les avant l’import.' }]);
  });
});
