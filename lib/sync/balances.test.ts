import { describe, expect, it } from 'vitest';
import { accountTotals, dropManuallyTracked, planBalanceAdjustments, type LedgerRow } from './balances';
import type { SyncedTransaction } from './types';

const row = (r: Partial<LedgerRow> & Pick<LedgerRow, 'type' | 'amount'>): LedgerRow => ({
  date: '2026-11-01', time: null, currency: 'EUR', stock_symbol: null, quantity: null, target_amount: null, target_currency: null, ...r,
});
const synced = (r: Partial<SyncedTransaction> & Pick<SyncedTransaction, 'type' | 'amount'>): SyncedTransaction => ({
  external_id: `x:${Math.random()}`, date: '2026-11-02', time: null, currency: 'EUR', description: '', stock_symbol: null, quantity: null, price_per_unit: null, target_amount: null, target_currency: null, ...r,
});

const base = {
  lineFor: (asset: string) => ({ ticker: `${asset}-USD`, currency: 'EUR' }),
  priceOf: (ticker: string) => ({ 'STETH-USD': 3000, 'ETH-USD': 3000, 'BTC-USD': 90000 } as Record<string, number>)[ticker] ?? null,
  adjustmentId: (asset: string) => `evm:0xabc:balance:${asset}:2026-12`,
  date: '2026-12-14',
  time: '19:30:00',
  label: 'Ledger',
};

describe('accountTotals', () => {
  it('counts quantities by ticker and cash by currency', () => {
    const { shares, cash } = accountTotals([
      row({ type: 'DEPOSIT', amount: 100, currency: 'USDC' }),
      row({ type: 'BUY', amount: 60, currency: 'USDC', stock_symbol: 'eth-usd', quantity: 0.02 }),
      row({ type: 'TRANSFER_IN', amount: 3000, stock_symbol: 'ETH-USD', quantity: 1 }),
      row({ type: 'CONVERSION', amount: 10, currency: 'USDC', target_amount: 9, target_currency: 'EUR' }),
    ]);
    expect(shares.get('ETH-USD')).toBeCloseTo(1.02);
    expect(cash.get('USDC')).toBeCloseTo(30);
    expect(cash.get('EUR')).toBeCloseTo(9);
  });
});

describe('dropManuallyTracked', () => {
  it('skips the imported history of assets already entered by hand, when the real balance covers them', () => {
    const manual = [row({ type: 'BUY', amount: 2500, currency: 'EUR', stock_symbol: 'ETH-USD', quantity: 1 })];
    const incoming = [
      synced({ type: 'TRANSFER_IN', amount: 3000, stock_symbol: 'ETH-USD', quantity: 1 }),
      synced({ type: 'TRANSFER_IN', amount: 3000, stock_symbol: 'STETH-USD', quantity: 1 }),
      synced({ type: 'BUY', amount: 100, currency: 'USDC', stock_symbol: 'ETH-USD', quantity: 0.03 }),
    ];
    const { kept, skippedAssets } = dropManuallyTracked(incoming, manual, new Set(['ETH', 'STETH', 'USDC']));
    expect(kept.map(t => t.stock_symbol)).toEqual(['STETH-USD']);
    // L'euro de l'achat manuel n'est pas suivi par l'adresse : rien n'est retiré pour lui.
    expect(skippedAssets).toEqual(['ETH']);
  });

  it('keeps everything when the asset is not recalibrated on a real balance', () => {
    const manual = [row({ type: 'BUY', amount: 2500, stock_symbol: 'ETH-USD', quantity: 1 })];
    const incoming = [synced({ type: 'TRANSFER_IN', amount: 3000, stock_symbol: 'ETH-USD', quantity: 1 })];
    expect(dropManuallyTracked(incoming, manual, new Set(['SOL'])).kept).toHaveLength(1);
  });
});

describe('planBalanceAdjustments', () => {
  it('adds the stETH that accrued without any transaction', () => {
    const { actions } = planBalanceAdjustments({
      ...base,
      rows: [row({ type: 'TRANSFER_IN', amount: 3000, stock_symbol: 'STETH-USD', quantity: 1 })],
      targets: new Map([['STETH', 1.0125]]),
    });
    expect(actions).toEqual([
      expect.objectContaining({ kind: 'insert', asset: 'STETH', row: expect.objectContaining({ type: 'TRANSFER_IN', stock_symbol: 'STETH-USD', quantity: 0.0125, price_per_unit: 3000, amount: 37.5, date: '2026-12-14', time: '19:30:00', external_id: 'evm:0xabc:balance:STETH:2026-12' }) }),
    ]);
  });

  it('updates the month line instead of adding another one, keeping its date', () => {
    const { actions } = planBalanceAdjustments({
      ...base,
      rows: [
        row({ type: 'TRANSFER_IN', amount: 3000, stock_symbol: 'STETH-USD', quantity: 1 }),
        row({ id: 'adj1', type: 'TRANSFER_IN', date: '2026-12-02', time: '08:00:00', amount: 30, stock_symbol: 'STETH-USD', quantity: 0.01, external_id: 'evm:0xabc:balance:STETH:2026-12' }),
      ],
      targets: new Map([['STETH', 1.015]]),
    });
    expect(actions).toEqual([
      expect.objectContaining({ kind: 'update', id: 'adj1', row: expect.objectContaining({ quantity: 0.015, date: '2026-12-02', time: '08:00:00' }) }),
    ]);
  });

  it('removes the month line once history explains the balance', () => {
    const { actions } = planBalanceAdjustments({
      ...base,
      rows: [
        row({ type: 'TRANSFER_IN', amount: 3000, stock_symbol: 'ETH-USD', quantity: 1.5 }),
        row({ id: 'adj2', type: 'TRANSFER_IN', amount: 1500, stock_symbol: 'ETH-USD', quantity: 0.5, external_id: 'evm:0xabc:balance:ETH:2026-12' }),
      ],
      targets: new Map([['ETH', 1.5]]),
    });
    expect(actions).toEqual([{ kind: 'delete', asset: 'ETH', id: 'adj2' }]);
  });

  it('brings a manual position down to the wallet, and stablecoins as cash', () => {
    const { actions } = planBalanceAdjustments({
      ...base,
      rows: [
        row({ type: 'BUY', amount: 2500, stock_symbol: 'ETH-USD', quantity: 1 }),
        row({ type: 'DEPOSIT', amount: 120, currency: 'USDC' }),
      ],
      targets: new Map([['ETH', 0.998], ['USDC', 250]]),
    });
    expect(actions.map(a => a.kind === 'delete' ? null : [a.row.type, a.row.quantity ?? a.row.amount, a.row.currency])).toEqual([
      ['TRANSFER_OUT', 0.002, 'EUR'],
      ['DEPOSIT', 130, 'USDC'],
    ]);
  });

  it('ignores dust and reports assets without a price', () => {
    const { actions, unpriced } = planBalanceAdjustments({
      ...base,
      rows: [row({ type: 'TRANSFER_IN', amount: 90000, stock_symbol: 'BTC-USD', quantity: 1 })],
      targets: new Map([['BTC', 1.00000001], ['PEPE', 1e6]]),
    });
    expect(actions).toEqual([]);
    expect(unpriced).toEqual(['PEPE']);
  });
});
