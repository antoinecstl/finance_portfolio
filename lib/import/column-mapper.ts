// Lecture déterministe d'un tableau d'opérations quelconque (CSV, Excel) :
// on reconnaît les colonnes à leur en-tête (français, anglais, allemand), on
// déduit le type d'opération de son libellé ou du signe du montant, sans appel
// à l'IA. Couvre les exports de courtiers et néo-courtiers (Trade Republic,
// Revolut, Degiro…), les relevés bancaires et les fichiers tenus à la main.
// Si le tableau n'est pas compris (pas de date ni de montant, types
// introuvables), on rend la main à l'extraction par IA.

import type { TransactionType } from '@/lib/types';
import type { ImportNote, ProposedTransaction } from './types';

export type ColumnRole =
  | 'date' | 'type' | 'description' | 'symbol' | 'isin' | 'name' | 'quantity' | 'price'
  | 'amount' | 'debit' | 'credit' | 'fee' | 'tax' | 'currency';

export function normalizeHeader(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Synonymes par rôle, du plus précis au plus vague (score décroissant).
const SYNONYMS: Record<ColumnRole, string[]> = {
  date: ['date', 'trade date', 'date operation', 'date d operation', 'date execution', 'date d execution', 'datetime', 'date heure', 'date time', 'date utc', 'datum', 'buchungstag', 'transaction date', 'time', 'jour'],
  type: ['type', 'transaction type', 'type d operation', 'operation', 'sens', 'side', 'nature', 'typ', 'transaktionstyp', 'action', 'categorie operation'],
  description: ['libelle', 'description', 'libelle operation', 'details', 'detail', 'wording', 'label', 'beschreibung', 'note', 'notes', 'commentaire', 'reference'],
  symbol: ['ticker', 'symbol', 'symbole', 'code', 'mnemo', 'mnemonique', 'pair', 'market', 'paire'],
  isin: ['isin', 'code isin', 'isin code', 'wkn isin'],
  name: ['name', 'nom', 'asset', 'titre', 'valeur', 'instrument', 'security', 'produit', 'actif', 'libelle valeur', 'product', 'wertpapier', 'asset name', 'nom du titre'],
  quantity: ['quantity', 'quantite', 'qte', 'shares', 'nombre', 'nombre de titres', 'nb titres', 'units', 'stuck', 'anzahl', 'executed', 'qty'],
  price: ['price', 'prix', 'cours', 'price per share', 'prix unitaire', 'unit price', 'kurs', 'execution price', 'prix d execution', 'cours d execution', 'avg price'],
  amount: ['amount', 'montant', 'total', 'net amount', 'montant net', 'montant total', 'value', 'betrag', 'net', 'montant eur', 'total amount', 'proceeds'],
  debit: ['debit', 'debit eur', 'sortie', 'soll'],
  credit: ['credit', 'credit eur', 'entree', 'haben'],
  fee: ['fee', 'fees', 'frais', 'commission', 'commissions', 'courtage', 'frais de courtage', 'gebuhren', 'gebuhr', 'comm fee'],
  tax: ['tax', 'taxes', 'impot', 'impots', 'steuer', 'steuern', 'withholding tax', 'ttf', 'prelevements'],
  currency: ['currency', 'devise', 'ccy', 'monnaie', 'wahrung'],
};

/** Colonnes reconnues : rôle → index dans la ligne. */
export type ColumnMap = Partial<Record<ColumnRole, number>>;

/**
 * Associe chaque rôle à la colonne dont l'en-tête lui ressemble le plus.
 * Une colonne ne sert qu'à un rôle ; correspondance exacte avant inclusion.
 */
export function mapColumns(headers: string[]): ColumnMap {
  const norm = headers.map(normalizeHeader);
  const candidates: Array<{ role: ColumnRole; index: number; score: number }> = [];
  (Object.keys(SYNONYMS) as ColumnRole[]).forEach((role) => {
    SYNONYMS[role].forEach((synonym, rank) => {
      norm.forEach((h, index) => {
        // « Date valeur », « Date de règlement » : des dates, jamais un nom ou un montant.
        if (!h || (role !== 'date' && /^(date|datum)\b/.test(h))) return;
        const exact = h === synonym;
        const contains = !exact && synonym.length >= 4 && (h.startsWith(`${synonym} `) || h.endsWith(` ${synonym}`) || h.includes(` ${synonym} `));
        if (exact || contains) candidates.push({ role, index, score: (exact ? 1000 : 500) - rank });
      });
    });
  });
  candidates.sort((a, b) => b.score - a.score);
  const map: ColumnMap = {};
  const used = new Set<number>();
  for (const c of candidates) {
    if (map[c.role] !== undefined || used.has(c.index)) continue;
    map[c.role] = c.index;
    used.add(c.index);
  }
  return map;
}

/** Ligne d'en-tête parmi les premières lignes (titres de relevé au-dessus du tableau). */
export function findHeaderRow(raw: string[][], maxScan = 15): { index: number; map: ColumnMap } | null {
  let best: { index: number; map: ColumnMap; score: number } | null = null;
  raw.slice(0, maxScan).forEach((row, index) => {
    const map = mapColumns(row);
    const hasDate = map.date !== undefined;
    const hasMoney = map.amount !== undefined || map.debit !== undefined || map.credit !== undefined || (map.quantity !== undefined && map.price !== undefined);
    if (!hasDate || !hasMoney) return;
    const score = Object.keys(map).length;
    if (!best || score > best.score) best = { index, map, score };
  });
  return best ? { index: (best as { index: number }).index, map: (best as { map: ColumnMap }).map } : null;
}

// ── Valeurs ─────────────────────────────────────────────────────────────────

/**
 * Nombre au format français (« 1 234,56 »), international (« 1,234.56 »),
 * suisse (« 1'234.56 »), comptable (« (12,50) » = négatif), avec ou sans
 * devise collée (« 0.5BTC », « 12,30 € »). Renvoie aussi l'unité collée.
 */
export function parseNumber(raw: string | null | undefined): { value: number; unit: string | null } | null {
  let s = (raw ?? '').replace(/[  ]/g, ' ').trim();
  if (!s || s === '-' || s === '—') return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  const unitMatch = /([A-Za-z€$£]{1,10})\s*$/.exec(s) ?? /^\s*([€$£]|[A-Z]{3,5})\s*/.exec(s);
  const unit = unitMatch ? unitMatch[1].replace('€', 'EUR').replace('$', 'USD').replace('£', 'GBP').toUpperCase() : null;
  s = s.replace(/[A-Za-z€$£]/g, '').replace(/[\s']/g, '');
  if (s.startsWith('+')) s = s.slice(1);
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  }
  if (!/^[\d.,]+$/.test(s)) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  let normalized: string;
  if (lastComma > -1 && lastDot > -1) normalized = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (lastComma > -1) normalized = (s.match(/,/g) ?? []).length > 1 ? s.replace(/,/g, '') : s.replace(',', '.');
  else normalized = (s.match(/\./g) ?? []).length > 1 ? s.replace(/\./g, '') : s;
  const value = Number(normalized);
  if (!Number.isFinite(value)) return null;
  return { value: negative ? -value : value, unit: unit && /^[A-Z]{2,10}$/.test(unit) ? unit : null };
}

// Mots-clés d'opération (normalisés), testés dans cet ordre : les plus spécifiques d'abord.
const TYPE_KEYWORDS: Array<[TransactionType, RegExp]> = [
  ['DIVIDEND', /\b(dividend\w*|coupons?|distribution|ausschuttung|div)\b/],
  ['INTEREST', /\b(interest\w*|interets?|zinsen|remuneration)\b/],
  ['FEE', /\b(fees?|frais|commission|courtage|droits de garde|custody|gebuhr\w*|ttf|taxe transact\w*)\b/],
  ['SELL', /\b(sell|sold|vente|vte|verkauf|cession)\b/],
  ['BUY', /\b(buy|bought|achat|ach|kauf|purchase|souscription|savings? plan|saveback|round ?up|plan d investissement)\b/],
  ['WITHDRAWAL', /\b(withdraw\w*|retrait|outbound|transfer out|virement emis|vir emis|card|carte|paiement|payment|auszahlung)\b/],
  ['DEPOSIT', /\b(deposit\w*|depot|versement|inbound|transfer in|virement recu|vir recu|bonus|cashback|einzahlung|credit|apport)\b/],
];

export function typeFromText(text: string): TransactionType | null {
  const t = ` ${normalizeHeader(text.replace(/_/g, ' '))} `;
  if (!t.trim()) return null;
  for (const [type, re] of TYPE_KEYWORDS) if (re.test(t)) return type;
  return null;
}

const QUOTES = ['FDUSD', 'USDT', 'USDC', 'BUSD', 'TUSD', 'EUR', 'USD', 'BTC', 'ETH', 'BNB'];

/** Paire d'échange « BTCUSDT », « ETH/EUR », « SOL-USDC » → actif et devise de cotation. */
export function splitPair(raw: string): { base: string; quote: string } | null {
  const v = raw.toUpperCase().replace(/[\s]/g, '');
  const sep = /^([A-Z0-9]{2,10})[/\-_]([A-Z]{3,5})$/.exec(v);
  if (sep) return { base: sep[1], quote: sep[2] };
  for (const q of QUOTES) if (v.length > q.length + 1 && v.endsWith(q)) return { base: v.slice(0, -q.length), quote: q };
  return null;
}

// ── Lecture des lignes ──────────────────────────────────────────────────────

export interface ColumnMapperResult {
  transactions: ProposedTransaction[];
  notes: ImportNote[];
  /** Part des lignes non vides transformées en transaction. */
  coverage: number;
  map: ColumnMap;
}

const cell = (row: string[], index: number | undefined) => (index === undefined ? '' : (row[index] ?? '').trim());

/**
 * Lit un tableau d'opérations. Null si les colonnes ne sont pas reconnues ;
 * sinon les transactions lues et la part des lignes comprises (le fichier est
 * confié à l'IA en dessous de 70 %).
 */
export function mapTabular(raw: string[][], options: { accountCurrency?: string; cryptoAccount?: boolean } = {}): ColumnMapperResult | null {
  const header = findHeaderRow(raw);
  if (!header) return null;
  const { map } = header;
  const body = raw.slice(header.index + 1).filter((row) => row.some((v) => (v ?? '').trim() !== ''));
  if (body.length === 0) return null;

  const transactions: ProposedTransaction[] = [];
  const notes: ImportNote[] = [];
  let skipped = 0;
  let foreignFees = 0;

  body.forEach((row, rowIndex) => {
    const dateRaw = cell(row, map.date);
    const typeRaw = cell(row, map.type);
    const description = [cell(row, map.description), cell(row, map.name)].filter(Boolean).join(' · ') || typeRaw;
    // Ligne de total ou de solde : pas une opération.
    if (!/\d/.test(dateRaw) && row.some((v) => /^\s*(total|solde|balance|sous[- ]total|subtotal)\b/i.test(v ?? ''))) {
      skipped++;
      return;
    }

    const amountN = parseNumber(cell(row, map.amount));
    const debitN = parseNumber(cell(row, map.debit));
    const creditN = parseNumber(cell(row, map.credit));
    const qtyN = parseNumber(cell(row, map.quantity));
    const priceN = parseNumber(cell(row, map.price));
    const feeN = parseNumber(cell(row, map.fee));
    const taxN = parseNumber(cell(row, map.tax));
    const signed = amountN?.value ?? (creditN ? Math.abs(creditN.value) : debitN ? -Math.abs(debitN.value) : null);

    const symbolRaw = cell(row, map.symbol);
    const pair = options.cryptoAccount && symbolRaw ? splitPair(symbolRaw) : null;
    const currency = (cell(row, map.currency) || pair?.quote || amountN?.unit || priceN?.unit || options.accountCurrency || 'EUR').toUpperCase();

    let type = typeFromText(typeRaw) ?? typeFromText(cell(row, map.description));
    if (!type && qtyN && (symbolRaw || cell(row, map.isin) || cell(row, map.name))) type = qtyN.value < 0 ? 'SELL' : 'BUY';
    if (!type && signed !== null) type = signed >= 0 ? 'DEPOSIT' : 'WITHDRAWAL';
    // Impôt remboursé (montant positif) : une entrée d'argent, pas un frais.
    if (type === 'FEE' && /\b(tax|impot|steuer)/i.test(typeRaw) && signed !== null && signed > 0) type = 'DEPOSIT';
    if (!type || (signed === null && !(qtyN && priceN))) {
      skipped++;
      return;
    }

    const isSecurity = type === 'BUY' || type === 'SELL' || type === 'DIVIDEND';
    const quantity = isSecurity && type !== 'DIVIDEND' && qtyN ? Math.abs(qtyN.value) : null;
    const price = isSecurity && type !== 'DIVIDEND' && priceN ? Math.abs(priceN.value) : null;
    let amount = signed !== null ? Math.abs(signed) : 0;
    // Frais payés dans une autre devise (BNB sur Binance) : non représentables dans cette ligne.
    const feeForeign = Boolean(feeN?.unit && feeN.unit !== currency && feeN.value !== 0);
    if (feeForeign) foreignFees++;
    const fees = (feeForeign ? 0 : Math.abs(feeN?.value ?? 0)) + (type !== 'FEE' && type !== 'DIVIDEND' ? Math.abs(taxN?.value ?? 0) : 0);
    // Montant net (frais inclus) d'un achat : on garde quantité × prix, les frais à part.
    if (isSecurity && type !== 'DIVIDEND' && quantity && price) amount = Math.round(quantity * price * 100) / 100;

    transactions.push({
      type,
      amount,
      fees,
      description: description.slice(0, 500),
      date: dateRaw,
      stock_symbol: isSecurity ? (pair ? `${pair.base}-USD` : symbolRaw || null) : null,
      isin: isSecurity ? cell(row, map.isin) || null : null,
      security_name: isSecurity ? cell(row, map.name) || null : null,
      quantity,
      price_per_unit: price,
      currency: /^[A-Z]{3,10}$/.test(currency) ? currency : options.accountCurrency ?? 'EUR',
      target_amount: null,
      target_currency: null,
    });
    void rowIndex;
  });

  const total = transactions.length + skipped;
  if (foreignFees > 0) notes.push({ code: 'fees_other_currency', row: null, message: `${foreignFees} ligne${foreignFees > 1 ? 's ont des frais' : ' a des frais'} payés dans une autre devise (ex. BNB) : non repris, ajoutez-les en frais si besoin.` });
  if (skipped > 0) notes.push({ code: 'rows_skipped', row: null, message: `${skipped} ligne${skipped > 1 ? 's' : ''} sans opération reconnue (totaux, soldes, lignes vides) ignorée${skipped > 1 ? 's' : ''}.` });
  return { transactions, notes, coverage: total > 0 ? transactions.length / total : 0, map };
}
