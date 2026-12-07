import { describe, expect, it } from 'vitest';
import { isIbkrStatement, parseIbkrStatement } from './ibkr';

const EN = [
  ['Statement', 'Header', 'Field Name', 'Field Value'],
  ['Statement', 'Data', 'BrokerName', 'Interactive Brokers'],
  ['Trades', 'Header', 'DataDiscriminator', 'Asset Category', 'Currency', 'Symbol', 'Date/Time', 'Quantity', 'T. Price', 'C. Price', 'Proceeds', 'Comm/Fee', 'Basis', 'Realized P/L', 'MTM P/L', 'Code'],
  ['Trades', 'Data', 'Order', 'Stocks', 'EUR', 'AIR', '2026-01-05, 10:12:01', '2', '170.5', '171', '-341', '-1.25', '342.25', '0', '1', 'O'],
  ['Trades', 'Data', 'Order', 'Stocks', 'USD', 'AAPL', '2026-01-06, 15:30:00', '-3', '230', '231', '690', '-1', '-600', '89', '0', 'C'],
  ['Trades', 'SubTotal', '', 'Stocks', 'EUR', 'AIR', '', '2', '', '', '-341', '-1.25', '', '', '', ''],
  ['Trades', 'Data', 'Order', 'Forex', 'USD', 'EUR.USD', '2026-01-04, 09:00:00', '1000', '1.085', '1.085', '-1085', '-2', '', '', '', ''],
  ['Trades', 'Data', 'Order', 'Equity and Index Options', 'USD', 'AAPL 260116C00250000', '2026-01-07, 15:30:00', '1', '2', '2', '-200', '-1', '', '', '', ''],
  ['Deposits & Withdrawals', 'Header', 'Currency', 'Settle Date', 'Description', 'Amount'],
  ['Deposits & Withdrawals', 'Data', 'EUR', '2026-01-02', 'Electronic Fund Transfer', '5000'],
  ['Deposits & Withdrawals', 'Data', 'Total', '', '', '5000'],
  ['Dividends', 'Header', 'Currency', 'Date', 'Description', 'Amount'],
  ['Dividends', 'Data', 'USD', '2026-02-13', 'AAPL(US0378331005) Cash Dividend USD 0.26 per Share (Ordinary Dividend)', '0.78'],
  ['Withholding Tax', 'Header', 'Currency', 'Date', 'Description', 'Amount', 'Code'],
  ['Withholding Tax', 'Data', 'USD', '2026-02-13', 'AAPL(US0378331005) Cash Dividend USD 0.26 per Share - US Tax', '-0.12', ''],
  ['Fees', 'Header', 'Subtitle', 'Currency', 'Date', 'Description', 'Amount'],
  ['Fees', 'Data', 'Other Fees', 'USD', '2026-02-03', 'Market data', '-1.50'],
  ['Interest', 'Header', 'Currency', 'Date', 'Description', 'Amount'],
  ['Interest', 'Data', 'EUR', '2026-02-04', 'EUR Credit Interest for Jan-2026', '3.21'],
  ['Financial Instrument Information', 'Header', 'Asset Category', 'Symbol', 'Description', 'Conid', 'Security ID', 'Listing Exch', 'Multiplier', 'Type', 'Code'],
  ['Financial Instrument Information', 'Data', 'Stocks', 'AIR', 'AIRBUS SE', '1', 'NL0000235190', 'SBF', '1', 'COMMON', ''],
  ['Financial Instrument Information', 'Data', 'Stocks', 'AAPL', 'APPLE INC', '2', 'US0378331005', 'NASDAQ', '1', 'COMMON', ''],
];

describe('relevé IBKR', () => {
  it('reconnaît un relevé d’activité', () => {
    expect(isIbkrStatement(EN)).toBe(true);
    expect(isIbkrStatement([['Statement', 'Header', 'Nom champ', 'Valeur champ'], ['Statement', 'Data', 'BrokerName', 'Interactive Brokers']])).toBe(true);
    expect(isIbkrStatement([['Date', 'Type', 'Montant'], ['2026-01-01', 'BUY', '1']])).toBe(false);
  });

  it('lit achats, ventes, change, mouvements, dividendes, retenues, frais et intérêts', () => {
    const { transactions, notes } = parseIbkrStatement(EN);
    expect(transactions.map((t) => [t.type, t.stock_symbol ?? null, t.amount, t.fees, t.currency, t.date])).toEqual([
      ['BUY', 'AIR.PA', 341, 1.25, 'EUR', '2026-01-05'],
      ['SELL', 'AAPL', 690, 1, 'USD', '2026-01-06'],
      ['CONVERSION', null, 1085, 0, 'USD', '2026-01-04'],
      ['DEPOSIT', null, 5000, 0, 'EUR', '2026-01-02'],
      ['DIVIDEND', 'AAPL', 0.78, 0, 'USD', '2026-02-13'],
      ['FEE', null, 0.12, 0, 'USD', '2026-02-13'],
      ['FEE', null, 1.5, 0, 'USD', '2026-02-03'],
      ['INTEREST', null, 3.21, 0, 'EUR', '2026-02-04'],
    ]);
    const buy = transactions[0];
    expect([buy.isin, buy.security_name, buy.quantity, buy.price_per_unit]).toEqual(['NL0000235190', 'AIRBUS SE', 2, 170.5]);
    expect([transactions[2].target_amount, transactions[2].target_currency]).toEqual([1000, 'EUR']);
    expect(notes.map((n) => n.code)).toEqual(['ibkr_category_skipped']);
  });

  it('relevé en français (en-têtes traduits)', () => {
    const FR = [
      ['Statement', 'Header', 'Nom champ', 'Valeur champ'],
      ['Transactions', 'Header', 'DataDiscriminator', "Catégorie d'actifs", 'Devise', 'Symbole', 'Date/Heure', 'Quantité', 'Prix trans.', 'Prix de clôt.', 'Produit', 'Comm/Tarif', 'Base', 'P/L réalisé', 'MTM P/L', 'Code'],
      ['Transactions', 'Data', 'Order', 'Actions', 'EUR', 'MC', '2026-03-02, 09:05:00', '1', '650', '651', '-650', '-3', '653', '0', '1', 'O'],
      ['Dépôts et retraits', 'Header', 'Devise', 'Date de règlement', 'Description', 'Montant'],
      ['Dépôts et retraits', 'Data', 'EUR', '2026-03-01', 'Virement', '1000'],
      ['Dividendes', 'Header', 'Devise', 'Date', 'Description', 'Montant'],
      ['Dividendes', 'Data', 'EUR', '2026-04-25', 'MC(FR0000121014) Dividende en espèces EUR 7.50 par action', '7.5'],
    ];
    const { transactions } = parseIbkrStatement(FR);
    expect(transactions.map((t) => [t.type, t.stock_symbol ?? null, t.amount, t.fees, t.date])).toEqual([
      ['BUY', 'MC', 650, 3, '2026-03-02'],
      ['DEPOSIT', null, 1000, 0, '2026-03-01'],
      ['DIVIDEND', 'MC', 7.5, 0, '2026-04-25'],
    ]);
    expect(transactions[2].isin).toBe('FR0000121014');
  });
});
