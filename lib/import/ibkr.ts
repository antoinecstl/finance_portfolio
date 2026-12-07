// Relevé d'activité Interactive Brokers (CSV, anglais ou français). Le fichier
// est découpé en sections : chaque ligne commence par le nom de la section
// puis « Header » ou « Data ». On lit les opérations (Trades, Deposits &
// Withdrawals, Dividends, Withholding Tax, Fees, Interest) et la table des
// instruments, qui donne l'ISIN et la place de cotation de chaque symbole.

import type { ImportNote, ProposedTransaction } from './types';
import { normalizeHeader, parseNumber } from './column-mapper';

type Section = 'trades' | 'deposits' | 'dividends' | 'withholding' | 'fees' | 'interest' | 'instruments';

const SECTIONS: Record<string, Section> = {
  trades: 'trades', transactions: 'trades', operations: 'trades',
  'deposits withdrawals': 'deposits', 'depots retraits': 'deposits', 'depots et retraits': 'deposits',
  dividends: 'dividends', dividendes: 'dividends',
  'withholding tax': 'withholding', 'retenue d impot': 'withholding', 'retenue a la source': 'withholding', 'retenues a la source': 'withholding',
  fees: 'fees', frais: 'fees',
  interest: 'interest', interets: 'interest',
  'financial instrument information': 'instruments', 'informations sur l instrument financier': 'instruments', 'informations sur les instruments financiers': 'instruments',
};

const STATEMENT_TITLES = new Set(['statement', 'releve', 'declaration', 'releve de compte']);

/** Le fichier est-il un relevé d'activité IBKR ? */
export function isIbkrStatement(raw: string[][] | undefined): boolean {
  if (!raw || raw.length < 2) return false;
  const first = raw[0];
  if (STATEMENT_TITLES.has(normalizeHeader(first[0] ?? '')) && normalizeHeader(first[1] ?? '') === 'header') return true;
  return raw.slice(0, 40).some((r) => normalizeHeader(r[1] ?? '') === 'header' && normalizeHeader(r[0] ?? '') in SECTIONS);
}

// Place de cotation IBKR → suffixe du fournisseur de cours.
const LISTING_SUFFIX: Record<string, string> = {
  SBF: '.PA', ENEXT: '.PA', 'ENEXT.FR': '.PA', AEB: '.AS', 'ENEXT.NL': '.AS', 'ENEXT.BE': '.BR', BVL: '.LS',
  IBIS: '.DE', IBIS2: '.DE', XETRA: '.DE', FWB: '.F', FWB2: '.F', GETTEX: '.DE',
  LSE: '.L', LSEETF: '.L', BVME: '.MI', 'BVME.ETF': '.MI', EBS: '.SW', SWX: '.SW', BM: '.MC',
  NASDAQ: '', NYSE: '', ARCA: '', AMEX: '', BATS: '', ISLAND: '', NMS: '',
};

function field(obj: Record<string, string>, names: string[]): string {
  for (const name of names) {
    const v = obj[name];
    if (v !== undefined && v !== '') return v.trim();
  }
  return '';
}

const F = {
  discriminator: ['datadiscriminator'],
  category: ['asset category', 'categorie d actifs', 'categorie d actif', 'categorie'],
  currency: ['currency', 'devise'],
  symbol: ['symbol', 'symbole'],
  dateTime: ['date time', 'date heure', 'date'],
  settleDate: ['settle date', 'date de reglement', 'date'],
  quantity: ['quantity', 'quantite'],
  price: ['t price', 'prix trans', 'prix de transaction', 'trade price'],
  proceeds: ['proceeds', 'produit', 'produits'],
  commission: ['comm fee', 'comm tarif', 'commission', 'comm frais'],
  description: ['description', 'libelle'],
  amount: ['amount', 'montant'],
  securityId: ['security id', 'id du titre', 'isin', 'id titre'],
  listing: ['listing exch', 'bourse de cotation', 'place de cotation'],
};

function dateOf(raw: string): string {
  // « 2026-03-05, 10:12:01 » ou « 2026-03-05 »
  return raw.split(/[,; ]/)[0] ?? '';
}

const num = (raw: string) => parseNumber(raw)?.value ?? null;

/** « AAPL(US0378331005) Cash Dividend USD 0.24 per Share » → symbole et ISIN. */
function securityFromDescription(text: string): { symbol: string | null; isin: string | null } {
  const m = /^([A-Z0-9.\- ]{1,15}?)\s*\(([A-Z]{2}[A-Z0-9]{9}\d)\)/.exec(text.trim());
  return m ? { symbol: m[1].trim(), isin: m[2] } : { symbol: null, isin: null };
}

export function parseIbkrStatement(raw: string[][]): { transactions: ProposedTransaction[]; notes: ImportNote[] } {
  const headers = new Map<string, string[]>();
  const records: Array<{ section: Section; data: Record<string, string> }> = [];

  for (const row of raw) {
    const sectionName = normalizeHeader(row[0] ?? '');
    const kind = normalizeHeader(row[1] ?? '');
    const section = SECTIONS[sectionName];
    if (!section) continue;
    if (kind === 'header') {
      headers.set(sectionName, row.slice(2).map(normalizeHeader));
      continue;
    }
    if (kind !== 'data') continue; // Total, SubTotal, Notes
    const cols = headers.get(sectionName);
    if (!cols) continue;
    const data: Record<string, string> = {};
    cols.forEach((c, i) => {
      data[c] = row[i + 2] ?? '';
    });
    // Lignes « Total » glissées dans les données.
    if (/^total/i.test(field(data, F.currency)) || /^total/i.test(field(data, F.category))) continue;
    records.push({ section, data });
  }

  // Instruments : symbole → ISIN, nom, place.
  const instruments = new Map<string, { isin: string | null; name: string; suffix: string | null }>();
  for (const { section, data } of records) {
    if (section !== 'instruments') continue;
    const symbol = field(data, F.symbol).split(',')[0].trim();
    if (!symbol) continue;
    const listing = field(data, F.listing).toUpperCase();
    instruments.set(symbol, {
      isin: /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(field(data, F.securityId)) ? field(data, F.securityId) : null,
      name: field(data, F.description),
      suffix: listing in LISTING_SUFFIX ? LISTING_SUFFIX[listing] : null,
    });
  }
  const ticker = (symbol: string) => {
    const info = instruments.get(symbol);
    return info?.suffix !== null && info?.suffix !== undefined ? `${symbol.replace(/\s+/g, '.')}${info.suffix}` : symbol;
  };

  const transactions: ProposedTransaction[] = [];
  const notes: ImportNote[] = [];
  let skippedCategories = 0;
  const base = { fees: 0, quantity: null, price_per_unit: null, target_amount: null, target_currency: null, stock_symbol: null } as const;

  for (const { section, data } of records) {
    const currency = field(data, F.currency).toUpperCase() || null;
    if (section === 'trades') {
      const discriminator = normalizeHeader(field(data, F.discriminator));
      if (discriminator && !['order', 'ordre', 'trade'].includes(discriminator)) continue;
      const category = normalizeHeader(field(data, F.category));
      const qty = num(field(data, F.quantity));
      const price = num(field(data, F.price));
      const proceeds = num(field(data, F.proceeds));
      const commission = Math.abs(num(field(data, F.commission)) ?? 0);
      const symbol = field(data, F.symbol);
      const date = dateOf(field(data, F.dateTime));
      if (qty === null || !symbol) continue;
      if (category.startsWith('forex')) {
        // « EUR.USD », quantité en EUR, produit en USD.
        const [baseCcy, quoteCcy] = symbol.split('.');
        if (!baseCcy || !quoteCcy || proceeds === null) continue;
        transactions.push({
          ...base, type: 'CONVERSION', date, description: `Change ${symbol}`,
          amount: Math.abs(qty > 0 ? proceeds : qty), currency: qty > 0 ? quoteCcy : baseCcy,
          target_amount: Math.abs(qty > 0 ? qty : proceeds), target_currency: qty > 0 ? baseCcy : quoteCcy,
        });
        continue;
      }
      if (!/stock|action|etf|fund|fonds|crypto/.test(category) && category) {
        skippedCategories++;
        continue;
      }
      const info = instruments.get(symbol);
      transactions.push({
        ...base,
        type: qty < 0 ? 'SELL' : 'BUY',
        date,
        description: `${qty < 0 ? 'Vente' : 'Achat'} ${Math.abs(qty)} ${info?.name || symbol}`,
        amount: price !== null ? Math.round(Math.abs(qty * price) * 100) / 100 : Math.abs(proceeds ?? 0),
        fees: commission,
        currency,
        stock_symbol: ticker(symbol),
        isin: info?.isin ?? null,
        security_name: info?.name ?? null,
        quantity: Math.abs(qty),
        price_per_unit: price !== null ? Math.abs(price) : null,
      });
      continue;
    }
    if (section === 'instruments') continue;

    const amount = num(field(data, F.amount));
    if (amount === null || amount === 0) continue;
    const description = field(data, F.description);
    const date = dateOf(section === 'deposits' ? field(data, F.settleDate) : field(data, ['date', ...F.settleDate]));
    if (section === 'deposits') {
      transactions.push({ ...base, type: amount > 0 ? 'DEPOSIT' : 'WITHDRAWAL', date, description, amount: Math.abs(amount), currency });
    } else if (section === 'dividends') {
      const sec = securityFromDescription(description);
      const symbol = sec.symbol ? ticker(sec.symbol) : null;
      transactions.push({
        ...base, type: amount > 0 ? 'DIVIDEND' : 'FEE', date, description, amount: Math.abs(amount), currency,
        stock_symbol: amount > 0 ? symbol : null,
        isin: sec.isin ?? (sec.symbol ? instruments.get(sec.symbol)?.isin ?? null : null),
        security_name: sec.symbol ? instruments.get(sec.symbol)?.name ?? null : null,
      });
    } else if (section === 'withholding' || section === 'fees') {
      transactions.push({ ...base, type: amount < 0 ? 'FEE' : 'DEPOSIT', date, description, amount: Math.abs(amount), currency });
    } else if (section === 'interest') {
      transactions.push({ ...base, type: amount > 0 ? 'INTEREST' : 'FEE', date, description, amount: Math.abs(amount), currency });
    }
  }

  if (skippedCategories > 0) {
    notes.push({ code: 'ibkr_category_skipped', row: null, message: `${skippedCategories} opération${skippedCategories > 1 ? 's' : ''} sur des options, futures ou obligations ignorée${skippedCategories > 1 ? 's' : ''} : non suivies par Fi-Hub.` });
  }
  return { transactions, notes };
}
