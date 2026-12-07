import { describe, expect, it } from 'vitest';
import type { Transaction } from './types';
import {
  calculateAccountCashByCurrencyAtDate,
  calculateAllPositionsAtDate,
  calculateModifiedDietzPerformance,
  calculatePositionsAtDate,
  type PortfolioHistoryPoint,
} from './portfolio-calculator';
import { simulateAccountSequence } from './transaction-validation';
import { cashDirection, externalFlowDirection, quantityDirection } from './transaction-kinds';

let n = 0;
function tx(p: Partial<Transaction>): Transaction {
  return {
    id: p.id ?? `t${++n}`,
    account_id: p.account_id ?? 'wallet',
    type: p.type ?? 'BUY',
    amount: p.amount ?? 0,
    currency: p.currency ?? 'USD',
    description: '',
    date: p.date ?? '2026-01-01',
    stock_symbol: p.stock_symbol,
    quantity: p.quantity,
    price_per_unit: p.price_per_unit,
    target_amount: null,
    target_currency: null,
    created_at: `${p.date ?? '2026-01-01'}T00:00:00Z`,
    fee_transaction_id: null,
    time: p.time ?? null,
  } as Transaction;
}

describe('effets des types', () => {
  it('un transfert bouge la quantité et compte comme flux externe, jamais le cash', () => {
    expect([quantityDirection('TRANSFER_IN'), cashDirection('TRANSFER_IN'), externalFlowDirection('TRANSFER_IN')]).toEqual([1, 0, 1]);
    expect([quantityDirection('TRANSFER_OUT'), cashDirection('TRANSFER_OUT'), externalFlowDirection('TRANSFER_OUT')]).toEqual([-1, 0, -1]);
    expect([quantityDirection('BUY'), cashDirection('BUY'), externalFlowDirection('BUY')]).toEqual([1, -1, 0]);
  });
});

describe('positions avec transferts', () => {
  const txs = [
    // Reçu sur le portefeuille : 0,5 BTC, prix de revient 40 000, valeur du jour 45 000.
    tx({ type: 'TRANSFER_IN', stock_symbol: 'BTC-USD', quantity: 0.5, price_per_unit: 40000, amount: 22500, date: '2026-01-10' }),
    tx({ type: 'DEPOSIT', amount: 30000, date: '2026-01-11' }),
    tx({ type: 'BUY', stock_symbol: 'BTC-USD', quantity: 0.5, price_per_unit: 60000, amount: 30000, date: '2026-01-12' }),
    // Envoi de 0,25 BTC vers une plateforme : sortie au PRU.
    tx({ type: 'TRANSFER_OUT', stock_symbol: 'BTC-USD', quantity: 0.25, price_per_unit: 70000, amount: 17500, date: '2026-02-01' }),
  ];

  it('le transfert entrant alimente le PRU, le sortant le laisse inchangé', () => {
    const p = calculatePositionsAtDate(txs, '2026-03-01', 'wallet').get('BTC-USD:USD')!;
    expect(p.quantity).toBeCloseTo(0.75);
    expect(p.averagePrice).toBeCloseTo(50000); // (0,5 × 40 000 + 0,5 × 60 000) / 1
    expect(p.totalInvested).toBeCloseTo(37500);
    expect(calculateAllPositionsAtDate(txs, '2026-03-01').size).toBe(1);
  });

  it('aucun effet sur le cash', () => {
    expect(calculateAccountCashByCurrencyAtDate(txs, 'wallet', '2026-03-01').get('USD') ?? 0).toBeCloseTo(0);
  });

  it('séquence valide : crypto reçue puis vendue le même jour', () => {
    const sameDay = [
      tx({ type: 'TRANSFER_IN', stock_symbol: 'ETH-USD', quantity: 2, price_per_unit: 3000, amount: 6000, date: '2026-04-01' }),
      tx({ type: 'SELL', stock_symbol: 'ETH-USD', quantity: 2, price_per_unit: 3100, amount: 6200, date: '2026-04-01' }),
    ];
    expect(simulateAccountSequence(sameDay).ok).toBe(true);
    const tooMuch = [tx({ type: 'TRANSFER_OUT', stock_symbol: 'ETH-USD', quantity: 1, price_per_unit: 3000, amount: 3000, date: '2026-04-02' })];
    const result = simulateAccountSequence(tooMuch);
    expect(result.ok).toBe(false);
  });
});

describe('performance', () => {
  it('un transfert entrant est un apport, pas un gain', () => {
    const history: PortfolioHistoryPoint[] = [
      { date: '2026-01-01', totalValue: 1000, stocksValue: 1000, savingsValue: 0, positions: [] },
      { date: '2026-01-31', totalValue: 2100, stocksValue: 2100, savingsValue: 0, positions: [] },
    ];
    const txs = [tx({ type: 'TRANSFER_IN', stock_symbol: 'BTC-USD', quantity: 0.01, price_per_unit: 100000, amount: 1000, currency: 'EUR', date: '2026-01-15' })];
    const perf = calculateModifiedDietzPerformance(history, txs, '2026-01-01', '2026-01-31');
    expect(perf.deposits).toBeCloseTo(1000);
    expect(perf.gainLoss).toBeCloseTo(100);
  });
});
