import { describe, expect, it } from 'vitest';
import { cryptoTicker, findIsin, isValidIsin, nameQueries, normalizeWrittenTicker, pickCandidate } from './security-resolver';
import { resolveImportSecurities, type ResolverDeps } from './resolve-securities';
import type { ProposedTransaction } from './types';

describe('ISIN', () => {
  it('vérifie la clé de contrôle', () => {
    expect(isValidIsin('US02079K1079')).toBe(true); // Alphabet
    expect(isValidIsin('FR0000120073')).toBe(true); // Air Liquide
    expect(isValidIsin('US02079K1078')).toBe(false);
    expect(isValidIsin('XX0000000000')).toBe(false);
  });

  it('trouve le premier ISIN valide dans les textes', () => {
    expect(findIsin(null, 'ACHAT ALPHABET US02079K1079 X10')).toBe('US02079K1079');
    expect(findIsin('REF AB1234567890')).toBeNull();
  });
});

describe('tickers écrits', () => {
  it('normalise les écritures de courtiers', () => {
    expect(normalizeWrittenTicker('EPA:ESE')).toBe('ESE.PA');
    expect(normalizeWrittenTicker('ESE FP')).toBe('ESE.PA');
    expect(normalizeWrittenTicker('NASDAQ:GOOGL')).toBe('GOOGL');
    expect(normalizeWrittenTicker('air.pa')).toBe('AIR.PA');
    expect(normalizeWrittenTicker('US02079K1079')).toBeNull();
    expect(normalizeWrittenTicker('ACH CPT BNPP S&P500')).toBeNull();
  });

  it('ramène une crypto à son ticker de valorisation', () => {
    expect(cryptoTicker('BTC')).toBe('BTC-USD');
    expect(cryptoTicker('btcusdc')).toBe('BTC-USD');
    expect(cryptoTicker('SOL/USDT')).toBe('SOL-USD');
    expect(cryptoTicker('USDC')).toBeNull();
  });
});

describe('libellés abrégés', () => {
  it('développe les abréviations et retire les mots d’opération', () => {
    expect(nameQueries('ACH CPT BNPP S&P500EUR ETF')[0]).toBe('BNP Paribas Easy S&P 500 ETF');
    expect(nameQueries('ACH CPT BNPETF STOXX 600')[0]).toBe('BNP Paribas Easy Stoxx Europe 600');
    expect(nameQueries('BNPP EASY S&P 500 UC.EUR ETF')[0]).toBe('BNP Paribas Easy S&P 500 ETF');
    expect(nameQueries('COUPONS KERING')).toEqual(['KERING']);
    expect(nameQueries('ROMPU AIR LIQUIDE')[0]).toBe('AIR LIQUIDE');
    expect(nameQueries('AMUNDI PEA MONDE (MSCI WORLD) UCITS ETF')[0]).toBe('AMUNDI PEA MONDE MSCI WORLD ETF');
  });

  it('raccourcit la requête mot à mot, sans descendre sous deux mots', () => {
    expect(nameQueries('ACH CPT BNPETF STOXX 600')).toEqual([
      'BNP Paribas Easy Stoxx Europe 600',
      'BNP Paribas Easy Stoxx Europe',
      'BNP Paribas Easy Stoxx',
    ]);
  });
});

describe('choix de la cotation', () => {
  const results = [
    { symbol: 'ESEH.DE', name: 'BNP Paribas Easy S&P 500', exchange: 'GER' },
    { symbol: 'ESE.PA', name: 'BNP Paribas Easy S&P 500', exchange: 'PAR' },
    { symbol: '0XC6.IL', name: 'BNP Paribas Easy S&P 500', exchange: 'IOB' },
  ];

  it('PEA : Paris d’abord', () => {
    expect(pickCandidate(results, { accountType: 'PEA' })?.symbol).toBe('ESE.PA');
  });

  it('compte-titres : la place d’origine de l’ISIN, sinon l’ordre du fournisseur, jamais le hors-cote', () => {
    const alphabet = [
      { symbol: 'ABEA.F', name: 'Alphabet', exchange: 'FRA' },
      { symbol: 'GOOGL', name: 'Alphabet', exchange: 'NMS' },
    ];
    expect(pickCandidate(alphabet, { accountType: 'CTO', isin: 'US02079K3059' })?.symbol).toBe('GOOGL');
    expect(pickCandidate([{ symbol: 'LVMHF', name: 'LVMH', exchange: 'PNK' }, { symbol: 'MC.PA', name: 'LVMH', exchange: 'PAR' }], { accountType: 'CTO' })?.symbol).toBe('MC.PA');
  });

  it('compte crypto : seulement les paires crypto', () => {
    expect(pickCandidate([{ symbol: 'COIN', name: 'Coinbase', exchange: 'NMS' }, { symbol: 'BTC-USD', name: 'Bitcoin', exchange: 'CCC' }], { accountType: 'CRYPTO' })?.symbol).toBe('BTC-USD');
  });
});

describe('resolveImportSecurities', () => {
  const tx = (patch: Partial<ProposedTransaction>): ProposedTransaction => ({
    type: 'BUY', amount: 100, fees: 0, description: '', date: '2026-01-05', quantity: 1, price_per_unit: 100, ...patch,
  });

  function fakeDeps(index: Record<string, Array<{ symbol: string; name: string; exchange: string }>>, quotes: Record<string, string>) {
    const searched: string[] = [];
    const deps: ResolverDeps = {
      search: async (q) => {
        searched.push(q);
        return index[q] ?? [];
      },
      verify: async (symbols) => new Map(symbols.filter((s) => s in quotes).map((s) => [s, quotes[s]])),
    };
    return { deps, searched };
  }

  it('résout par ISIN, par ticker écrit et par libellé, une fois par titre', async () => {
    const { deps, searched } = fakeDeps(
      {
        US02079K1079: [{ symbol: 'GOOG', name: 'Alphabet Inc.', exchange: 'NMS' }],
        'BNP Paribas Easy S&P 500 ETF': [],
        'BNP Paribas Easy S&P 500': [{ symbol: 'ESE.PA', name: 'BNP Paribas Easy S&P 500 UCITS ETF', exchange: 'PAR' }],
      },
      { 'AIR.PA': 'Airbus SE' }
    );
    const rows = [
      tx({ description: 'ACHAT ALPHABET', isin: 'US02079K1079', stock_symbol: 'AAPL' }),
      tx({ description: 'ACH CPT BNPP S&P500EUR ETF' }),
      tx({ description: 'ACH CPT BNPP S&P500EUR ETF', date: '2026-02-05' }),
      tx({ stock_symbol: 'EPA:AIR' }),
      tx({ type: 'DEPOSIT', description: 'VIR' }),
    ];
    const { transactions, notes } = await resolveImportSecurities(rows, { accountType: 'CTO' }, deps);
    expect(transactions.map((t) => [t.stock_symbol, t.symbol_check])).toEqual([
      ['GOOG', 'verified'],
      ['ESE.PA', 'to_review'],
      ['ESE.PA', 'to_review'],
      ['AIR.PA', 'verified'],
      [undefined, undefined],
    ]);
    expect(searched.filter((q) => q.startsWith('BNP')).length).toBe(2); // une seule résolution pour les deux lignes
    expect(notes.map((n) => n.code)).toEqual(['security_from_label']);
  });

  it('signale un titre introuvable sans inventer de ticker', async () => {
    const { deps } = fakeDeps({}, {});
    const { transactions, notes } = await resolveImportSecurities([tx({ type: 'DIVIDEND', description: 'COUPONS SOCIETE INCONNUE', quantity: null, price_per_unit: null })], { accountType: 'PEA' }, deps);
    expect(transactions[0].symbol_check).toBe('unresolved');
    expect(transactions[0].stock_symbol).toBeNull();
    expect(notes[0].code).toBe('security_unresolved');
  });

  it('écarte un résultat de recherche sans mot commun avec le libellé', async () => {
    const { deps } = fakeDeps({ KERING: [{ symbol: 'XYZ', name: 'Autre Société', exchange: 'PAR' }] }, {});
    const { transactions } = await resolveImportSecurities([tx({ description: 'COUPONS KERING', type: 'DIVIDEND' })], { accountType: 'PEA' }, deps);
    expect(transactions[0].symbol_check).toBe('unresolved');
  });
});
