import { describe, expect, it } from 'vitest';
import { accountTotals, assetOfTicker, dropManuallyTracked, planBalanceAdjustments, type AdjustmentAction, type LedgerRow } from './balances';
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

describe('positions held on several tickers (BTC-EUR and BTC-USD)', () => {
  const prices: Record<string, number> = { BTC: 90000, SOL: 58, STETH: 1500, UNI: 6 };
  const input = (rows: LedgerRow[], targets: Array<[string, number]>, line: Record<string, { ticker: string; currency: string }> = {}) => ({
    ...base,
    rows,
    targets: new Map(targets),
    lineFor: (asset: string) => line[asset] ?? { ticker: `${asset}-USD`, currency: 'EUR' },
    priceOf: (ticker: string) => prices[assetOfTicker(ticker)] ?? null,
  });
  /** Applique un plan comme le fait la synchro (la mise à jour ne change pas le ticker en base). */
  const apply = (rows: LedgerRow[], actions: AdjustmentAction[]): LedgerRow[] => {
    let next = [...rows];
    for (const a of actions) {
      if (a.kind === 'delete') next = next.filter(r => r.id !== a.id);
      else if (a.kind === 'insert') next.push({ ...a.row, id: `id:${a.row.external_id}` });
      else next = next.map(r => (r.id === a.id ? { ...r, type: a.row.type, amount: a.row.amount, currency: a.row.currency, quantity: a.row.quantity } : r));
    }
    return next;
  };
  const total = (rows: LedgerRow[], asset: string) =>
    [...accountTotals(rows).shares].filter(([t]) => assetOfTicker(t) === asset).reduce((sum, [, q]) => sum + q, 0);

  const ledger: LedgerRow[] = [
    row({ id: 'b1', type: 'TRANSFER_IN', amount: 7, stock_symbol: 'BTC-EUR', quantity: 0.00029166 }),
    row({ id: 'b2', type: 'TRANSFER_IN', amount: 1399.52, stock_symbol: 'BTC-EUR', quantity: 0.0243708 }),
    row({ id: 'b3', type: 'TRANSFER_IN', amount: 5521.13, currency: 'USDC', stock_symbol: 'BTC-USD', quantity: 0.07072377 }),
    row({ id: 's1', type: 'TRANSFER_IN', amount: 599.47, stock_symbol: 'SOL-EUR', quantity: 9.46262043 }),
    row({ id: 's2', type: 'TRANSFER_IN', amount: 1176.73, currency: 'USDC', stock_symbol: 'SOL-USD', quantity: 15.36349419 }),
  ];
  const lines = { BTC: { ticker: 'BTC-EUR', currency: 'EUR' }, SOL: { ticker: 'SOL-USD', currency: 'USDC' } };
  const real: Array<[string, number]> = [['BTC', 0.09538623], ['SOL', 24.82611462]];

  it('adds nothing when the tickers together match the real balance', () => {
    expect(planBalanceAdjustments(input(ledger, real, lines)).actions).toEqual([]);
  });

  it('removes the adjustments that duplicated the other ticker, and nothing else', () => {
    const inflated = [
      ...ledger,
      row({ id: 'badBtc', type: 'TRANSFER_IN', date: '2026-12-15', time: '23:59:59', amount: 3031.06, stock_symbol: 'BTC-EUR', quantity: 0.07072377, external_id: base.adjustmentId('BTC') }),
      row({ id: 'badSol', type: 'TRANSFER_IN', date: '2026-12-16', time: '23:59:59', amount: 549.31, currency: 'USDC', stock_symbol: 'SOL-USD', quantity: 9.46262043, external_id: base.adjustmentId('SOL') }),
    ];
    const { actions } = planBalanceAdjustments(input(inflated, real, lines));
    expect(actions).toEqual([{ kind: 'delete', asset: 'BTC', id: 'badBtc' }, { kind: 'delete', asset: 'SOL', id: 'badSol' }]);
    const healed = apply(inflated, actions);
    expect(healed).toEqual(ledger);
    expect(total(healed, 'BTC')).toBeCloseTo(0.09538623, 10);
    expect(total(healed, 'SOL')).toBeCloseTo(24.82611462, 10);
    expect(planBalanceAdjustments(input(healed, real, lines)).actions).toEqual([]);
  });

  it('spreads a decrease over the lines without driving any of them below zero', () => {
    const target: Array<[string, number]> = [['BTC', 0.05]];
    const first = planBalanceAdjustments(input(ledger, target, lines));
    expect(first.actions.map(a => a.kind === 'delete' ? null : [a.kind, a.row.type, a.row.stock_symbol, a.row.currency, a.row.quantity])).toEqual([
      ['insert', 'TRANSFER_OUT', 'BTC-EUR', 'EUR', 0.02466246],
      ['insert', 'TRANSFER_OUT', 'BTC-USD', 'USDC', 0.02072377],
    ]);
    expect(new Set(first.actions.map(a => a.kind === 'delete' ? '' : a.row.external_id)).size).toBe(2);
    const after = apply(ledger, first.actions);
    expect(total(after, 'BTC')).toBeCloseTo(0.05, 10);
    for (const q of accountTotals(after).shares.values()) expect(q).toBeGreaterThanOrEqual(-1e-9);
    // Deuxième synchro sans mouvement, puis retour au solde d'origine.
    expect(planBalanceAdjustments(input(after, target, lines)).actions).toEqual([]);
    expect(apply(after, planBalanceAdjustments(input(after, real, lines)).actions)).toEqual(ledger);
  });

  it('keeps the month line on its ticker even if the main line changes', () => {
    const grown = apply(ledger, planBalanceAdjustments(input(ledger, [['BTC', 0.1]], lines)).actions);
    const other = { BTC: { ticker: 'BTC-USD', currency: 'USDC' } };
    const { actions } = planBalanceAdjustments(input(grown, [['BTC', 0.11]], other));
    expect(actions).toEqual([expect.objectContaining({ kind: 'update', row: expect.objectContaining({ stock_symbol: 'BTC-EUR', currency: 'EUR' }) })]);
    expect(total(apply(grown, actions), 'BTC')).toBeCloseTo(0.11, 10);
  });

  it('follows the stETH rebase and leaves the line alone when nothing moved', () => {
    const steth = [row({ id: 'e1', type: 'TRANSFER_IN', amount: 648, currency: 'USD', stock_symbol: 'STETH-USD', quantity: 0.540594983093 })];
    const line = { STETH: { ticker: 'STETH-USD', currency: 'USD' } };
    const one = apply(steth, planBalanceAdjustments(input(steth, [['STETH', 0.613791279812]], line)).actions);
    expect(one).toHaveLength(2);
    expect(planBalanceAdjustments(input(one, [['STETH', 0.613791279812]], line)).actions).toEqual([]);
    const two = apply(one, planBalanceAdjustments(input(one, [['STETH', 0.6139]], line)).actions);
    expect(two).toHaveLength(2);
    expect(total(two, 'STETH')).toBeCloseTo(0.6139, 10);
  });

  it('counts numbered provider tickers and 1:1 wrappers with their asset', () => {
    expect(['UNI7083-USD', 'UNI-EUR', 'WBTC-USD', 'STETH-USD', 'ETH-USD'].map(assetOfTicker)).toEqual(['UNI', 'UNI', 'BTC', 'STETH', 'ETH']);
    const rows = [row({ type: 'BUY', amount: 60, stock_symbol: 'UNI7083-USD', quantity: 10 })];
    expect(planBalanceAdjustments(input(rows, [['UNI', 10]], { UNI: { ticker: 'UNI7083-USD', currency: 'EUR' } })).actions).toEqual([]);
  });
});
