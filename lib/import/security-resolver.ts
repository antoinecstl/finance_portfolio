// Résolution des titres d'un import (logique pure, testée) : à partir de ce que
// porte le document (ISIN, ticker écrit « EPA:ESE », libellé abrégé « ACH CPT
// BNPP S&P500EUR ETF »), on construit des requêtes de recherche, puis on
// choisit la cotation adaptée au compte (place européenne pour un PEA).
// L'IA d'extraction ne devine plus de ticker : elle relève ISIN et nom, la
// correspondance est faite ici, de façon reproductible.

import type { AccountType } from '@/lib/types';

/** Résultat de recherche du fournisseur de cours (symbole, nom, code de place). */
export interface SecurityCandidate {
  symbol: string;
  name: string;
  exchange: string;
}

export type ResolutionMethod = 'ticker' | 'isin' | 'name';

export interface SecurityResolution {
  symbol: string;
  name: string;
  method: ResolutionMethod;
  /** Correspondance sûre (ISIN, ticker vérifié) ou à vérifier (libellé). */
  confident: boolean;
}

// ── ISIN ────────────────────────────────────────────────────────────────────

const ISIN_RE = /\b([A-Z]{2}[A-Z0-9]{9}[0-9])\b/g;

/** Clé de contrôle d'un ISIN (Luhn sur les chiffres, lettres converties A=10…Z=35). */
export function isValidIsin(value: string): boolean {
  if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(value)) return false;
  const digits = value
    .split('')
    .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
    .join('');
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Premier ISIN valide trouvé dans les textes (champ dédié, libellé, symbole). */
export function findIsin(...texts: Array<string | null | undefined>): string | null {
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.toUpperCase().matchAll(ISIN_RE)) {
      if (isValidIsin(match[1])) return match[1];
    }
  }
  return null;
}

// ── Tickers écrits par les courtiers ────────────────────────────────────────

// Préfixe de place (Google Finance, Bloomberg, codes MIC) → suffixe du fournisseur.
const VENUE_SUFFIX: Record<string, string> = {
  EPA: '.PA', XPAR: '.PA', PAR: '.PA', FP: '.PA',
  AMS: '.AS', EAM: '.AS', XAMS: '.AS', NA: '.AS',
  EBR: '.BR', XBRU: '.BR', BB: '.BR',
  ETR: '.DE', XETRA: '.DE', XETR: '.DE', GY: '.DE', FRA: '.F',
  LON: '.L', LSE: '.L', XLON: '.L', LN: '.L',
  BIT: '.MI', MIL: '.MI', XMIL: '.MI', IM: '.MI',
  SWX: '.SW', VTX: '.SW', XSWX: '.SW', SW: '.SW',
  BME: '.MC', XMAD: '.MC', SM: '.MC',
  ELI: '.LS', XLIS: '.LS',
  NASDAQ: '', NYSE: '', NYSEARCA: '', NYSEAMERICAN: '', US: '', UW: '', UN: '',
};

/**
 * Ticker normalisé à partir de l'écriture du document : « EPA:ESE » → ESE.PA,
 * « ESE FP » → ESE.PA, « air.pa » → AIR.PA. Null si ce n'est pas un ticker.
 */
export function normalizeWrittenTicker(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim().toUpperCase();
  if (!value || value.length > 24 || isValidIsin(value)) return null;
  const prefixed = /^([A-Z]+):([A-Z0-9.\-]+)$/.exec(value);
  if (prefixed && prefixed[1] in VENUE_SUFFIX) return prefixed[2] + VENUE_SUFFIX[prefixed[1]];
  const bloomberg = /^([A-Z0-9.\-]+)\s+([A-Z]{2})(?:\s+EQUITY)?$/.exec(value);
  if (bloomberg && bloomberg[2] in VENUE_SUFFIX) return bloomberg[1] + VENUE_SUFFIX[bloomberg[2]];
  if (/^\^?[A-Z0-9][A-Z0-9.\-=]{0,14}$/.test(value)) return value;
  return null;
}

// ── Libellés abrégés ────────────────────────────────────────────────────────

// Mots d'opération et de relevé, sans rapport avec le nom du titre.
const NOISE = new Set([
  'ACH', 'ACHAT', 'ACHATS', 'VTE', 'VENTE', 'VENTES', 'CPT', 'COMPTANT', 'SRD', 'ORDRE', 'EXECUTE', 'EXEC',
  'COUPON', 'COUPONS', 'DIVIDENDE', 'DIVIDENDES', 'DIV', 'ROMPU', 'ROMPUS', 'ACTION', 'ACTIONS', 'TITRE', 'TITRES',
  'SOUSCRIPTION', 'RACHAT', 'ACC', 'DIST', 'CAP', 'C', 'D', 'EUR', 'USD', 'UCITS', 'UC', 'BOURSE', 'ETRANGERE',
  'OPCVM', 'FCP', 'SICAV', 'PART', 'PARTS', 'QTE', 'QUANTITE', 'COURS', 'PRIX', 'NET', 'BRUT', 'FRAIS', 'TTF', 'SA', 'SE',
]);

// Abréviations fréquentes des relevés (banques, courtiers) → nom recherchable.
const EXPANSIONS: Array<[RegExp, string]> = [
  [/\bBNP\s*P(?:ARIBAS)?\.?\s*EASY\b|\bBNPP?\s*ETF\b|\bBNPETF\b|\bBNPP\b/g, ' BNP Paribas Easy '],
  [/\bAM\.\s*|\bAMUNDI\s*ETF\b/g, ' Amundi '],
  [/\bLYX(?:OR)?\b/g, ' Lyxor '],
  [/\bISHS?\b|\bISHARES\b/g, ' iShares '],
  [/\bXTR(?:ACKERS)?\b|\bDBX\b/g, ' Xtrackers '],
  [/\bS\s*&\s*P\s*500\b|\bS&P500\w*/g, ' S&P 500 '],
  [/\bSTOXX\s*600\b|\bSTX\s*600\b/g, ' Stoxx Europe 600 '],
  [/\bNASDAQ\s*-?\s*100\b|\bNDX\b/g, ' Nasdaq 100 '],
  [/\bEM\.?\b|\bEMERG\w*\b/g, ' Emergent '],
  [/\bWLD\b/g, ' World '],
  [/\bES\.?\b|\bESG\b/g, ' ESG '],
];

/**
 * Requêtes de recherche par nom, de la plus précise à la plus large :
 * libellé nettoyé et développé, puis raccourci mot à mot (au moins deux mots).
 */
export function nameQueries(label: string | null | undefined): string[] {
  let text = ` ${(label ?? '').toUpperCase()} `;
  text = text.replace(ISIN_RE, ' ').replace(/\bT\.?\b/g, ' ');
  for (const [re, replacement] of EXPANSIONS) text = text.replace(re, replacement);
  const words: string[] = [];
  for (const raw of text.replace(/[^A-Za-z0-9&'\- ]/g, ' ').split(/\s+/)) {
    const w = raw.replace(/^[\-']+|[\-']+$/g, '');
    // Nombres gardés s'ils font partie du nom (S&P 500, Stoxx 600) ; montants et quantités écartés.
    if (!w || NOISE.has(w.toUpperCase()) || /^\d{5,}$/.test(w) || /^\d+[.,]\d+$/.test(w)) continue;
    if (!words.some((x) => x.toUpperCase() === w.toUpperCase())) words.push(w);
  }
  const queries: string[] = [];
  for (let n = words.length; n >= Math.min(2, words.length); n--) {
    const q = words.slice(0, n).join(' ');
    if (q.length >= 3 && !queries.includes(q)) queries.push(q);
    if (queries.length >= 3) break;
  }
  return queries;
}

// ── Choix de la cotation ────────────────────────────────────────────────────

// Places européennes réglementées (codes du fournisseur).
const EU_VENUES = ['PAR', 'AMS', 'BRU', 'LIS', 'MIL', 'GER', 'MCE', 'HEL', 'STO', 'CPH', 'OSL', 'VIE', 'EBS', 'IOB', 'LSE'];
const US_VENUES = ['NMS', 'NYQ', 'NGM', 'NCM', 'ASE', 'PCX', 'BTS', 'NAS'];
// Places secondaires et hors cote : seulement en dernier recours.
const MINOR_VENUES = ['PNK', 'OQB', 'OQX', 'STU', 'DUS', 'MUN', 'BER', 'HAM', 'FRA', 'HAN', 'SAO', 'MEX', 'BUE'];
const ISIN_COUNTRY_VENUE: Record<string, string> = {
  FR: 'PAR', NL: 'AMS', BE: 'BRU', PT: 'LIS', IT: 'MIL', DE: 'GER', ES: 'MCE', FI: 'HEL', SE: 'STO', DK: 'CPH', NO: 'OSL',
  AT: 'VIE', CH: 'EBS', GB: 'LSE', US: 'NMS', CA: 'TOR',
};

function venueRank(exchange: string, accountType: AccountType | null, isin: string | null): number {
  const ex = exchange.toUpperCase();
  if (MINOR_VENUES.includes(ex)) return 100;
  const home = isin ? ISIN_COUNTRY_VENUE[isin.slice(0, 2)] : undefined;
  if (accountType === 'PEA' || accountType === 'ASSURANCE_VIE') {
    // PEA : Paris d'abord (ETF « PEA »), puis les autres places européennes.
    if (ex === 'PAR') return 0;
    const eu = EU_VENUES.indexOf(ex);
    return eu >= 0 ? 10 + eu : US_VENUES.includes(ex) ? 60 : 50;
  }
  // Compte-titres : la place d'origine de la société, sinon l'ordre du fournisseur.
  if (home && (ex === home || (home === 'NMS' && US_VENUES.includes(ex)))) return 0;
  return 20;
}

/** Meilleure cotation parmi les résultats de recherche, ou null. */
export function pickCandidate(
  candidates: SecurityCandidate[],
  options: { accountType: AccountType | null; isin?: string | null }
): SecurityCandidate | null {
  const isCryptoAccount = options.accountType === 'CRYPTO';
  const usable = candidates.filter((c) => (isCryptoAccount ? /-(USD|EUR)$/.test(c.symbol) : !/-(USD|EUR|USDT|USDC)$/.test(c.symbol)));
  if (usable.length === 0) return null;
  return usable
    .map((c, index) => ({ c, rank: venueRank(c.exchange, options.accountType, options.isin ?? null) * 100 + index }))
    .sort((a, b) => a.rank - b.rank)[0].c;
}

/** Ticker crypto de valorisation : « BTC », « BTCUSDC », « btc-usdt » → BTC-USD. */
export function cryptoTicker(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim().toUpperCase().replace(/[\s/_]/g, '');
  const m = /^([A-Z0-9]{2,10}?)(?:-?(USD|USDT|USDC|EUR|BUSD))?$/.exec(value);
  if (!m || ['USD', 'EUR', 'USDT', 'USDC', 'BUSD', 'DAI'].includes(m[1])) return null;
  return `${m[1]}-USD`;
}
