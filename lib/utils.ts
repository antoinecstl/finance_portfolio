import { type ClassValue, clsx } from 'clsx';
import type { Account, AccountType } from './types';

const HIGH_PRECISION_CURRENCY_CODES = new Set([
  'BTC', 'ETH', 'SOL', 'BNB', 'ADA', 'XRP', 'DOGE', 'DOT', 'AVAX', 'MATIC',
  'USDC', 'USDT', 'BUSD', 'DAI',
]);

export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}

export function formatCurrency(amount: number, currency: string = 'EUR'): string {
  const normalizedCurrency = (currency || 'EUR').toUpperCase();
  const fallbackDecimals = amount !== 0 && Math.abs(amount) < 1 ? 8 : 2;

  // Intl.NumberFormat only accepts 3-letter currency codes. Stablecoins such as
  // USDC/USDT are account currencies in this app, so format them as amounts plus
  // code instead of throwing a RangeError in the UI.
  if (!/^[A-Z]{3}$/.test(normalizedCurrency)) {
    return `${formatNumber(amount, fallbackDecimals)} ${normalizedCurrency}`;
  }

  if (fallbackDecimals > 2 && HIGH_PRECISION_CURRENCY_CODES.has(normalizedCurrency)) {
    return `${formatNumber(amount, fallbackDecimals)} ${normalizedCurrency}`;
  }

  try {
    return new Intl.NumberFormat('fr-FR', {
      style: 'currency',
      currency: normalizedCurrency,
    }).format(amount);
  } catch {
    return `${formatNumber(amount, fallbackDecimals)} ${normalizedCurrency}`;
  }
}

export function formatCurrencyBreakdown(
  buckets: Record<string, number> | undefined,
  fallbackCurrency: string = 'EUR'
): string {
  const entries = Object.entries(buckets ?? {})
    .filter(([, amount]) => Math.abs(amount) > 0.0001)
    .sort(([a], [b]) => a.localeCompare(b));

  if (entries.length === 0) {
    return formatCurrency(0, fallbackCurrency);
  }

  return entries
    .map(([currency, amount]) => formatCurrency(amount, currency))
    .join(' + ');
}

export function formatNumber(num: number, decimals: number = 2): string {
  return new Intl.NumberFormat('fr-FR', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(num);
}

/** Montant en euros arrondi à l'unité, pour les tableaux denses. */
export function formatCurrencyRounded(amount: number): string {
  return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(amount);
}

/** Montant compact pour les axes de graphiques : 1 250 → « 1,3k€ », 980 → « 980€ ». */
export function formatAxisCurrency(value: number): string {
  if (Math.abs(value) >= 1000) {
    return `${formatNumber(value / 1000, value % 1000 === 0 ? 0 : 1)}k€`;
  }
  return `${value.toFixed(0)}€`;
}

export function formatPercent(num: number): string {
  const sign = num >= 0 ? '+' : '';
  return `${sign}${formatNumber(num, 2)}%`;
}

export function formatDate(date: string | Date): string {
  return new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(date));
}

// Formate une heure stockée en TIME (HH:MM:SS) pour affichage : HH:MM.
// Renvoie '' si null/undefined.
export function formatTime(time: string | null | undefined): string {
  if (!time) return '';
  // Accepte HH:MM ou HH:MM:SS, ne garde que HH:MM.
  const match = /^(\d{2}:\d{2})/.exec(time);
  return match ? match[1] : time;
}

export function formatDateTime(date: string | Date): string {
  return new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(date));
}

export function getAccountTypeLabel(type: string): string {
  const labels: Record<string, string> = {
    PEA: 'PEA',
    LIVRET_A: 'Livret A',
    LDDS: 'LDDS',
    CTO: 'Compte-titres',
    ASSURANCE_VIE: 'Assurance-vie',
    PEL: 'PEL',
    CRYPTO: 'Crypto',
    AUTRE: 'Autre',
  };
  return labels[type] || type;
}

export function getTransactionTypeLabel(type: string): string {
  const labels: Record<string, string> = {
    DEPOSIT: 'Dépôt',
    WITHDRAWAL: 'Retrait',
    BUY: 'Achat',
    SELL: 'Vente',
    DIVIDEND: 'Dividende',
    INTEREST: 'Intérêts',
    FEE: 'Frais',
    CONVERSION: 'Conversion',
    TRANSFER_IN: 'Transfert entrant',
    TRANSFER_OUT: 'Transfert sortant',
  };
  return labels[type] || type;
}

// Couleurs pour les graphiques de répartition, alignées avec app/globals.css.
export const CHART_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
  'var(--chart-7)',
  'var(--chart-8)',
  'var(--chart-9)',
  'var(--chart-10)',
];

export function getSectorColor(index: number): string {
  return CHART_COLORS[index % CHART_COLORS.length];
}

const ACCOUNT_COLOR_SLOTS = 8;
export const OTHER_ACCOUNTS_COLOR = 'var(--ink-soft)';

/**
 * Couleur fixe de chaque compte, dans l'ordre des comptes (création) : la
 * couleur suit le compte, pas son rang. Au-delà de 8 comptes, les suivants
 * partagent la couleur neutre "Autres" plutôt que de réutiliser une teinte.
 */
export function getAccountColorMap(accounts: Array<{ id: string }>): Map<string, string> {
  const colored = accounts.length <= ACCOUNT_COLOR_SLOTS ? ACCOUNT_COLOR_SLOTS : ACCOUNT_COLOR_SLOTS - 1;
  return new Map(
    accounts.map((account, index) => [
      account.id,
      index < colored ? `var(--account-${index + 1})` : OTHER_ACCOUNTS_COLOR,
    ])
  );
}

// Défaut "peut détenir des positions" pour un type donné.
// PEA, CTO, ASSURANCE_VIE, CRYPTO → true. Livrets / PEL / AUTRE → false.
export function defaultSupportsPositions(type: AccountType): boolean {
  return type === 'PEA' || type === 'CTO' || type === 'ASSURANCE_VIE' || type === 'CRYPTO';
}

// Source de vérité unique pour savoir si un compte peut détenir des positions actions.
// Si `supports_positions` est explicitement défini en BDD, il prime.
// Sinon, fallback sur le défaut du type. Permet à un compte AUTRE d'être marqué éligible.
export function accountSupportsPositions(account: Pick<Account, 'type' | 'supports_positions'>): boolean {
  if (account.supports_positions === true || account.supports_positions === false) {
    return account.supports_positions;
  }
  return defaultSupportsPositions(account.type);
}

// Détection : un symbole est crypto si son suffixe -USD/-USDT/-EUR/-GBP/-BTC/-ETH
// correspond à une paire de cotation (ex: BTC-USD, ETH-USDT). Les actions
// utilisent des suffixes de bourse (.PA, .L, .DE, ...) qui ne matchent pas.
const CRYPTO_QUOTE_SUFFIXES = /-(USD|USDT|USDC|EUR|GBP|CHF|BTC|ETH)$/i;

export function isCryptoSymbol(symbol: string | null | undefined): boolean {
  if (!symbol) return false;
  return CRYPTO_QUOTE_SUFFIXES.test(symbol.trim());
}

export function getCryptoBaseSymbol(symbol: string | null | undefined): string {
  const clean = (symbol ?? '').trim().toUpperCase();
  const match = clean.match(CRYPTO_QUOTE_SUFFIXES);
  if (!match) return clean;
  return clean.slice(0, clean.length - match[0].length);
}

export function getCryptoQuoteCurrency(symbol: string | null | undefined): string | null {
  const clean = (symbol ?? '').trim().toUpperCase();
  const match = clean.match(CRYPTO_QUOTE_SUFFIXES);
  return match?.[1]?.toUpperCase() ?? null;
}

// Compatibilité actif ↔ type de compte.
// CRYPTO n'accepte que des cryptos ; tous les autres types refusent les cryptos.
// Sans symbole (DEPOSIT/WITHDRAWAL/INTEREST/FEE), la transaction est toujours valide.
export function accountTypeAllowsAsset(
  accountType: AccountType,
  stockSymbol: string | null | undefined
): boolean {
  if (!stockSymbol) return true;
  const isCrypto = isCryptoSymbol(stockSymbol);
  if (accountType === 'CRYPTO') return isCrypto;
  return !isCrypto;
}

export function canChangeAccountType(currentType: AccountType, nextType: AccountType): boolean {
  return currentType === nextType || (currentType !== 'CRYPTO' && nextType !== 'CRYPTO');
}

export function assetAccountMismatchMessage(accountType: AccountType): string {
  return accountType === 'CRYPTO'
    ? 'Un compte Crypto ne peut contenir que des actifs crypto (ex: BTC-USD).'
    : 'Les cryptos ne peuvent être ajoutées que dans un compte de type Crypto.';
}
