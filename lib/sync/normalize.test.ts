import { describe, expect, it } from 'vitest';
import { normalizeMovements, type Holding } from './normalize';
import type { RawMovement } from './types';

const prices: Record<string, number> = { 'BTC:EUR': 50_000, 'BTC:USD': 55_000, 'ETH:USD': 3_000, 'ETH:EUR': 2_700, 'SOL:EUR': 150 };
const ctx = (holdings: Array<[string, Holding]> = []) => ({
  source: 'test',
  label: 'Ledger',
  accountCurrency: 'EUR',
  holdings: new Map(holdings),
  priceAt: (asset: string, _date: string, currency: string) => prices[`${asset}:${currency}`] ?? null,
});

describe('normalizeMovements', () => {
  it('turns a crypto reception into a transfer valued at the day price', () => {
    const { transactions } = normalizeMovements(
      [{ kind: 'in', id: 'tx1', date: '2026-03-01T10:20:30Z', asset: 'BTC', quantity: 0.1 }],
      ctx(),
    );
    expect(transactions).toEqual([
      expect.objectContaining({
        external_id: 'test:tx1', type: 'TRANSFER_IN', stock_symbol: 'BTC-USD', quantity: 0.1,
        price_per_unit: 50_000, amount: 5_000, currency: 'EUR', date: '2026-03-01', time: '10:20:30',
      }),
    ]);
  });

  it('keeps the ticker and currency already used on the account', () => {
    const { transactions } = normalizeMovements(
      [{ kind: 'out', id: 'tx2', date: '2026-03-01', asset: 'XBT', quantity: 0.05, fee: { asset: 'BTC', quantity: 0.0001 } }],
      ctx([['BTC', { ticker: 'BTC-EUR', currency: 'EUR' }]]),
    );
    expect(transactions.map(t => [t.type, t.stock_symbol, t.quantity, t.external_id])).toEqual([
      ['TRANSFER_OUT', 'BTC-EUR', 0.05, 'test:tx2'],
      ['TRANSFER_OUT', 'BTC-EUR', 0.0001, 'test:tx2:fee'],
    ]);
    expect(transactions[0].time).toBeNull();
  });

  it('treats fiat and stablecoins as cash', () => {
    const { transactions } = normalizeMovements(
      [
        { kind: 'in', id: 'd1', date: '2026-01-02', asset: 'ZEUR', quantity: 1000 },
        { kind: 'in', id: 'r1', date: '2026-01-03', asset: 'USDC', quantity: 2.5, reward: true },
        { kind: 'out', id: 'w1', date: '2026-01-04', asset: 'USDT', quantity: 100, fee: { asset: 'USDT', quantity: 1 } },
      ],
      ctx(),
    );
    expect(transactions.map(t => [t.type, t.currency, t.amount])).toEqual([
      ['DEPOSIT', 'EUR', 1000],
      ['INTEREST', 'USDC', 2.5],
      ['WITHDRAWAL', 'USDT', 100],
      ['FEE', 'USDT', 1],
    ]);
  });

  it('records a trade against a currency as a buy or a sell', () => {
    const { transactions } = normalizeMovements(
      [
        { kind: 'trade', id: 'o1', date: '2026-02-01', side: 'buy', asset: 'ETH', quantity: 2, quoteAsset: 'EUR', quoteQuantity: 5000, fee: { asset: 'EUR', quantity: 5 } },
        { kind: 'trade', id: 'o2', date: '2026-02-02', side: 'sell', asset: 'ETH', quantity: 1, quoteAsset: 'EUR', quoteQuantity: 2800 },
      ],
      ctx(),
    );
    expect(transactions.map(t => [t.type, t.stock_symbol, t.quantity, t.price_per_unit, t.amount, t.currency])).toEqual([
      ['BUY', 'ETH-USD', 2, 2500, 5000, 'EUR'],
      ['FEE', null, null, null, 5, 'EUR'],
      ['SELL', 'ETH-USD', 1, 2800, 2800, 'EUR'],
    ]);
  });

  it('reads « bought EUR with BTC » as a sale of BTC', () => {
    const { transactions } = normalizeMovements(
      [{ kind: 'trade', id: 'o3', date: '2026-02-03', side: 'buy', asset: 'EUR', quantity: 500, quoteAsset: 'BTC', quoteQuantity: 0.01 }],
      ctx(),
    );
    expect(transactions).toEqual([expect.objectContaining({ type: 'SELL', stock_symbol: 'BTC-USD', quantity: 0.01, amount: 500, price_per_unit: 50_000, currency: 'EUR' })]);
  });

  it('splits a crypto-to-crypto swap into a sale and a purchase in USD', () => {
    const { transactions } = normalizeMovements(
      [{ kind: 'trade', id: 's1', date: '2026-02-04', side: 'buy', asset: 'BTC', quantity: 0.1, quoteAsset: 'ETH', quoteQuantity: 2 }],
      ctx(),
    );
    expect(transactions.map(t => [t.type, t.stock_symbol, t.quantity, t.amount, t.currency])).toEqual([
      ['SELL', 'ETH-USD', 2, 6000, 'USD'],
      ['BUY', 'BTC-USD', 0.1, 6000, 'USD'],
    ]);
  });

  it('falls back to transfers when the swapped lines use different currencies', () => {
    const { transactions } = normalizeMovements(
      [{ kind: 'trade', id: 's2', date: '2026-02-04', side: 'sell', asset: 'BTC', quantity: 0.1, quoteAsset: 'ETH', quoteQuantity: 2 }],
      ctx([['BTC', { ticker: 'BTC-USD', currency: 'EUR' }], ['ETH', { ticker: 'ETH-USD', currency: 'USD' }]]),
    );
    expect(transactions.map(t => [t.type, t.stock_symbol, t.currency])).toEqual([
      ['TRANSFER_OUT', 'BTC-USD', 'EUR'],
      ['TRANSFER_IN', 'ETH-USD', 'USD'],
    ]);
  });

  it('pays in one currency for a line held in another', () => {
    const { transactions } = normalizeMovements(
      [{ kind: 'trade', id: 'o4', date: '2026-02-05', side: 'buy', asset: 'BTC', quantity: 0.01, quoteAsset: 'USDT', quoteQuantity: 560 }],
      ctx([['BTC', { ticker: 'BTC-EUR', currency: 'EUR' }]]),
    );
    expect(transactions.map(t => [t.type, t.currency, t.amount, t.stock_symbol])).toEqual([
      ['WITHDRAWAL', 'USDT', 560, null],
      ['TRANSFER_IN', 'EUR', 500, 'BTC-EUR'],
    ]);
  });

  it('skips unpriced tokens and lists them', () => {
    const result = normalizeMovements(
      [{ kind: 'in', id: 'x', date: '2026-02-05', asset: 'PEPE', quantity: 1e9 }] as RawMovement[],
      ctx(),
    );
    expect(result.transactions).toEqual([]);
    expect(result.unpriced).toEqual(['PEPE']);
  });
});
