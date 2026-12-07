import { describe, expect, it } from 'vitest';
import { averageCostBefore, matchInternalTransfers, withOpeningBalances, type StoredTransaction } from './reconcile';
import type { SyncedTransaction } from './types';

const synced = (t: Partial<SyncedTransaction> & Pick<SyncedTransaction, 'type' | 'date' | 'amount'>): SyncedTransaction => ({
  external_id: `x:${Math.random()}`,
  time: null,
  currency: 'EUR',
  description: '',
  stock_symbol: null,
  quantity: null,
  price_per_unit: null,
  target_amount: null,
  target_currency: null,
  ...t,
});

const stored = (t: Partial<StoredTransaction> & Pick<StoredTransaction, 'id' | 'type' | 'date' | 'amount'>): StoredTransaction => ({
  account_id: 'a1',
  time: null,
  created_at: '2026-01-01T00:00:00Z',
  currency: 'EUR',
  stock_symbol: null,
  quantity: null,
  price_per_unit: null,
  target_amount: null,
  target_currency: null,
  ...t,
});

const ctx = { source: 'kraken', label: 'Kraken', priceAt: () => 40_000 };

describe('withOpeningBalances', () => {
  it('adds nothing when the history is complete', () => {
    const incoming = [
      synced({ type: 'DEPOSIT', date: '2026-01-01', amount: 1000 }),
      synced({ type: 'BUY', date: '2026-01-02', amount: 800, stock_symbol: 'BTC-USD', quantity: 0.02, price_per_unit: 40_000 }),
      synced({ type: 'TRANSFER_OUT', date: '2026-01-03', amount: 800, stock_symbol: 'BTC-USD', quantity: 0.02, price_per_unit: 40_000 }),
    ];
    const result = withOpeningBalances([], incoming, ctx);
    expect(result.openings).toEqual([]);
    expect(result.transactions).toHaveLength(3);
  });

  it('opens the missing cash and quantity before the first synced operation', () => {
    const incoming = [
      synced({ type: 'SELL', date: '2026-03-05', amount: 2000, stock_symbol: 'BTC-USD', quantity: 0.05, price_per_unit: 40_000 }),
      synced({ type: 'WITHDRAWAL', date: '2026-03-01', amount: 300 }),
      synced({ type: 'WITHDRAWAL', date: '2026-03-06', amount: 2500 }),
    ];
    const result = withOpeningBalances([], incoming, ctx);
    expect(result.openings.map(o => [o.type, o.date, o.time, o.amount, o.stock_symbol, o.quantity])).toEqual([
      ['DEPOSIT', '2026-03-01', '00:00:00', 800, null, null],
      ['TRANSFER_IN', '2026-03-05', '00:00:00', 2000, 'BTC-USD', 0.05],
    ]);
    expect(result.transactions.map(t => t.date)).toEqual(['2026-03-01', '2026-03-01', '2026-03-05', '2026-03-05', '2026-03-06']);
    expect(result.transactions[0].type).toBe('DEPOSIT');
  });

  it('counts what the account already holds', () => {
    const existing = [stored({ id: 'e1', type: 'DEPOSIT', date: '2025-12-01', amount: 500 })];
    const result = withOpeningBalances(existing, [synced({ type: 'WITHDRAWAL', date: '2026-01-10', amount: 700 })], ctx);
    expect(result.openings.map(o => o.amount)).toEqual([200]);
  });

  it('credits the target currency of a conversion', () => {
    const incoming = [
      synced({ type: 'DEPOSIT', date: '2026-01-01', amount: 1000 }),
      synced({ type: 'CONVERSION', date: '2026-01-02', amount: 1000, target_amount: 1080, target_currency: 'USDC' }),
      synced({ type: 'BUY', date: '2026-01-03', currency: 'USDC', amount: 1000, stock_symbol: 'ETH-USD', quantity: 0.3, price_per_unit: 3333 }),
    ];
    expect(withOpeningBalances([], incoming, ctx).openings).toEqual([]);
  });
});

describe('averageCostBefore', () => {
  it('uses the weighted average cost and keeps it through partial exits', () => {
    const txs = [
      stored({ id: '1', type: 'BUY', date: '2026-01-01', amount: 1000, stock_symbol: 'BTC-USD', quantity: 0.1 }),
      stored({ id: '2', type: 'TRANSFER_IN', date: '2026-01-02', amount: 900, stock_symbol: 'BTC-USD', quantity: 0.1, price_per_unit: 20_000 }),
      stored({ id: '3', type: 'SELL', date: '2026-01-03', amount: 3000, stock_symbol: 'BTC-USD', quantity: 0.1 }),
    ];
    expect(averageCostBefore(txs, 'BTC-USD', 'EUR', '2026-01-04')).toBeCloseTo(15_000);
    expect(averageCostBefore(txs, 'BTC-USD', 'EUR', '2026-01-01')).toBeCloseTo(10_000);
  });
});

describe('matchInternalTransfers', () => {
  const exchange = [
    stored({ id: 'b1', account_id: 'cex', type: 'BUY', date: '2026-01-01', amount: 2000, stock_symbol: 'BTC-USD', quantity: 0.1 }),
    stored({ id: 'o1', account_id: 'cex', type: 'TRANSFER_OUT', date: '2026-02-01', amount: 4000, stock_symbol: 'BTC-USD', quantity: 0.1, price_per_unit: 40_000 }),
  ];

  it('gives a reception the cost price of the sending account', () => {
    const incoming = [synced({ type: 'TRANSFER_IN', date: '2026-02-02', amount: 3996, stock_symbol: 'BTC-USD', quantity: 0.0999, price_per_unit: 40_000 })];
    const match = matchInternalTransfers(incoming, 'ledger', [], exchange);
    expect(match.incomingPrices.get(0)).toBeCloseTo(20_000);
  });

  it('ignores transfers too far apart or of another asset', () => {
    const late = [synced({ type: 'TRANSFER_IN', date: '2026-02-10', amount: 4000, stock_symbol: 'BTC-USD', quantity: 0.1, price_per_unit: 40_000 })];
    const eth = [synced({ type: 'TRANSFER_IN', date: '2026-02-01', amount: 4000, stock_symbol: 'ETH-USD', quantity: 0.1, price_per_unit: 40_000 })];
    expect(matchInternalTransfers(late, 'ledger', [], exchange).incomingPrices.size).toBe(0);
    expect(matchInternalTransfers(eth, 'ledger', [], exchange).incomingPrices.size).toBe(0);
  });

  it('updates a reception already stored on another account when the sending side syncs later', () => {
    const ledger = [stored({ id: 'r1', account_id: 'ledger', type: 'TRANSFER_IN', date: '2026-02-02', amount: 4000, stock_symbol: 'BTC-USD', quantity: 0.1, price_per_unit: 40_000 })];
    const incoming = [
      synced({ type: 'BUY', date: '2026-01-01', amount: 2500, stock_symbol: 'BTC-USD', quantity: 0.1 }),
      synced({ type: 'TRANSFER_OUT', date: '2026-02-01', amount: 4000, stock_symbol: 'BTC-USD', quantity: 0.1, price_per_unit: 40_000 }),
    ];
    const match = matchInternalTransfers(incoming, 'cex', [], ledger);
    expect(match.storedPrices.get('r1')).toBeCloseTo(25_000);
  });
});

describe('orderForInsert', () => {
  it('puts the reception before the send of the same second and makes times distinct', async () => {
    const { orderForInsert } = await import('./reconcile');
    const rows = orderForInsert([
      synced({ type: 'TRANSFER_OUT', date: '2026-01-01', time: '10:00:00', amount: 1, stock_symbol: 'BTC-USD', quantity: 0.1, price_per_unit: 10 }),
      synced({ type: 'TRANSFER_IN', date: '2026-01-01', time: '10:00:00', amount: 1, stock_symbol: 'BTC-USD', quantity: 0.2, price_per_unit: 10 }),
      synced({ type: 'DEPOSIT', date: '2026-01-01', time: null, amount: 5 }),
    ]);
    expect(rows.map(r => [r.type, r.time])).toEqual([
      ['DEPOSIT', null],
      ['TRANSFER_IN', '10:00:00'],
      ['TRANSFER_OUT', '10:00:00.000001'],
    ]);
  });
});
