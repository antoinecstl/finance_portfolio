import { describe, expect, it } from 'vitest';
import { findHeaderRow, mapColumns, mapTabular, parseNumber, splitPair, typeFromText } from './column-mapper';

describe('parseNumber', () => {
  it('lit les formats courants', () => {
    expect(parseNumber('1 234,56')).toEqual({ value: 1234.56, unit: null });
    expect(parseNumber('1,234.56')).toEqual({ value: 1234.56, unit: null });
    expect(parseNumber("1'234.50")).toEqual({ value: 1234.5, unit: null });
    expect(parseNumber('-12,30 €')).toEqual({ value: -12.3, unit: 'EUR' });
    expect(parseNumber('(45.00)')).toEqual({ value: -45, unit: null });
    expect(parseNumber('0.5BTC')).toEqual({ value: 0.5, unit: 'BTC' });
    expect(parseNumber('1000USDT')).toEqual({ value: 1000, unit: 'USDT' });
    expect(parseNumber('')).toBeNull();
    expect(parseNumber('abc')).toBeNull();
  });
});

describe('types et paires', () => {
  it('reconnaît le type depuis le libellé (FR, EN, DE, codes de néo-courtier)', () => {
    expect(typeFromText('ACHAT CPT AIR LIQUIDE')).toBe('BUY');
    expect(typeFromText('PRIVATE_MARKET_BUY')).toBe('BUY');
    expect(typeFromText('TRANSFER_INSTANT_INBOUND')).toBe('DEPOSIT');
    expect(typeFromText('BONUS')).toBe('DEPOSIT');
    expect(typeFromText('Verkauf')).toBe('SELL');
    expect(typeFromText('COUPONS KERING')).toBe('DIVIDEND');
    expect(typeFromText('INTEREST_PAYMENT')).toBe('INTEREST');
    expect(typeFromText('DROITS DE GARDE')).toBe('FEE');
    expect(typeFromText('CARD_TRANSACTION')).toBe('WITHDRAWAL');
    expect(typeFromText('')).toBeNull();
  });

  it('sépare une paire d’échange', () => {
    expect(splitPair('BTCUSDT')).toEqual({ base: 'BTC', quote: 'USDT' });
    expect(splitPair('ETH/EUR')).toEqual({ base: 'ETH', quote: 'EUR' });
    expect(splitPair('SOLUSDC')).toEqual({ base: 'SOL', quote: 'USDC' });
  });
});

describe('colonnes', () => {
  it('associe les en-têtes aux rôles, une colonne par rôle', () => {
    const map = mapColumns(['Date', 'Date valeur', 'Libellé', 'Montant', 'Devise', 'Catégorie']);
    expect(map).toMatchObject({ date: 0, description: 2, amount: 3, currency: 4 });
    expect(map.name).toBeUndefined(); // « Date valeur » n'est pas un nom de titre
  });

  it('trouve l’en-tête sous des lignes de titre', () => {
    const raw = [['Relevé de compte', '', ''], ['Client : X', '', ''], ['Date', 'Opération', 'Montant'], ['05/01/2026', 'VIREMENT RECU', '100,00']];
    expect(findHeaderRow(raw)?.index).toBe(2);
  });
});

describe('mapTabular', () => {
  it('export complet d’un néo-courtier (colonnes Trade Republic)', () => {
    const raw = [
      ['datetime', 'date', 'account_type', 'category', 'type', 'asset_class', 'name', 'symbol', 'shares', 'price', 'amount', 'fee', 'tax', 'currency', 'original_amount', 'original_currency', 'fx_rate', 'description', 'transaction_id', 'counterpart'],
      ['2026-01-05T09:00:00Z', '2026-01-05', 'DEFAULT', 'CASH', 'TRANSFER_INSTANT_INBOUND', '', '', '', '', '', '500.00', '', '', 'EUR', '', '', '', 'Virement', 'a1', ''],
      ['2026-01-06T10:00:00Z', '2026-01-06', 'DEFAULT', 'TRADING', 'BUY', 'STOCK', 'Air Liquide', 'FR0000120073', '2', '170.00', '-341.00', '-1.00', '', 'EUR', '', '', '', '', 'a2', ''],
      ['2026-02-01T10:00:00Z', '2026-02-01', 'DEFAULT', 'CASH', 'INTEREST_PAYMENT', '', '', '', '', '', '1.23', '', '', 'EUR', '', '', '', '', 'a3', ''],
    ];
    const result = mapTabular(raw)!;
    expect(result.coverage).toBe(1);
    expect(result.transactions.map((t) => [t.type, t.amount, t.fees, t.stock_symbol, t.security_name, t.quantity, t.price_per_unit, t.date])).toEqual([
      ['DEPOSIT', 500, 0, null, null, null, null, '2026-01-05'],
      ['BUY', 340, 1, 'FR0000120073', 'Air Liquide', 2, 170, '2026-01-06'],
      ['INTEREST', 1.23, 0, null, null, null, null, '2026-02-01'],
    ]);
  });

  it('fichier tenu à la main (Date, Type, Ticker, Quantity, Price…)', () => {
    const raw = [
      ['Date', 'Type', 'Ticker', 'Asset', 'Quantity', 'Price per share', 'Amount', 'Fee', 'Note'],
      ['2026-03-02', 'Buy', 'CW8.PA', 'Amundi MSCI World', '1', '548.20', '548.20', '0', ''],
      ['2026-03-10', 'Sell', 'AIR.PA', 'Airbus', '-2', '201,60', '403,20', '1,5', ''],
      ['', '', '', 'Total', '', '', '951,40', '', ''],
    ];
    const result = mapTabular(raw)!;
    expect(result.transactions.map((t) => [t.type, t.stock_symbol, t.quantity, t.price_per_unit, t.amount, t.fees])).toEqual([
      ['BUY', 'CW8.PA', 1, 548.2, 548.2, 0],
      ['SELL', 'AIR.PA', 2, 201.6, 403.2, 1.5],
    ]);
    expect(result.notes.map((n) => n.code)).toEqual(['rows_skipped']);
  });

  it('relevé bancaire : type d’après le libellé, sinon d’après le signe', () => {
    const raw = [
      ['Date', 'Date valeur', 'Libellé', 'Montant', 'Devise', 'Catégorie'],
      ['05/01/2026', '05/01/2026', 'VIR RECU SALAIRE', '2 000,00', 'EUR', 'Revenus'],
      ['06/01/2026', '06/01/2026', 'PRLV ASSURANCE', '-45,10', 'EUR', 'Assurance'],
      ['07/01/2026', '07/01/2026', 'FRAIS TENUE DE COMPTE', '-2,00', 'EUR', 'Banque'],
    ];
    const result = mapTabular(raw)!;
    expect(result.transactions.map((t) => [t.type, t.amount, t.date])).toEqual([
      ['DEPOSIT', 2000, '05/01/2026'],
      ['WITHDRAWAL', 45.1, '06/01/2026'],
      ['FEE', 2, '07/01/2026'],
    ]);
  });

  it('historique de trades d’une plateforme crypto (paires, unités collées, frais en BNB)', () => {
    const raw = [
      ['Date(UTC)', 'Pair', 'Side', 'Price', 'Executed', 'Amount', 'Fee'],
      ['2026-01-05 10:00:00', 'BTCUSDT', 'BUY', '95000', '0.01BTC', '950USDT', '0.0001BNB'],
      ['2026-01-06 11:00:00', 'SOLUSDC', 'SELL', '180', '2SOL', '360USDC', '0.36USDC'],
    ];
    const result = mapTabular(raw, { cryptoAccount: true })!;
    expect(result.transactions.map((t) => [t.type, t.stock_symbol, t.currency, t.quantity, t.price_per_unit, t.amount, t.fees])).toEqual([
      ['BUY', 'BTC-USD', 'USDT', 0.01, 95000, 950, 0],
      ['SELL', 'SOL-USD', 'USDC', 2, 180, 360, 0.36],
    ]);
    expect(result.notes.map((n) => n.code)).toContain('fees_other_currency');
  });

  it('rend la main à l’IA quand le tableau n’est pas compris', () => {
    expect(mapTabular([['Statement', 'Header', 'Nom champ', 'Valeur champ']])).toBeNull();
    expect(mapTabular([['col_1', 'col_2'], ['a', 'b']])).toBeNull();
  });
});
